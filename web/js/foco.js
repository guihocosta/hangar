// Pomodoro: o relógio roda no navegador (sobrevive a recarregar a página); cada bloco de foco
// vira uma linha na nota mensal do vault, de onde saem as estatísticas.
import { $, state, api, toast, esc, pad, dayKey, hm, fmtDur, shortDate, WDS, areaColor, tt, candidates, undated, pref } from "./core.js";

const KEY = "pomo";
const LABEL = { foco: "Foco", curta: "Pausa curta", longa: "Pausa longa" };
const fc = () => state.cfg?.foco || { minutos: 25, pausa_curta: 5, pausa_longa: 15, ciclos: 4, meta_diaria: 8, auto_pausa: true, auto_foco: false, hora_extra: true, som: true, aviso: true };
// p.dur: minutos de foco escolhidos na própria tela (vale até trocar de novo); sem ele, o de Ajustes
const durMin = (phase) => Math.max(1, Number({ foco: p.dur || fc().minutos, curta: fc().pausa_curta, longa: fc().pausa_longa }[phase]) || 1);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const stamp = (d) => `${dayKey(d)}T${hm(d)}`;

let p = load();
let lastTitle = "";
let audio = null;
let sched = null; // som do fim já agendado no AudioContext: { key: endsAt, nodes }
let onComplete = null; // concluir no TickTick (vem do main.js)
let ttByTitle = new Map();

function load() {
  const s = pref(KEY);
  return s && s.phase ? { pending: [], ...s } : { phase: "foco", status: "idle", cycle: 0, task: "", area: "", pending: [] };
}
function persist() { pref(KEY, p); }

/** Virou o dia: a contagem até a pausa longa recomeça. Só com o relógio parado, para não cortar uma fase no meio. */
function rollDay() {
  const today = dayKey(new Date());
  if (p.day === today || p.status !== "idle") return false;
  if (p.day) { p.cycle = 0; p.phase = "foco"; }
  p.day = today;
  persist();
  return true;
}

const planMs = () => (p.plan || durMin(p.phase)) * 60000;
function leftMs() {
  if (p.status === "over") return 0;
  if (p.status === "run") return Math.max(0, p.endsAt - Date.now());
  if (p.status === "pause") return p.left;
  return durMin(p.phase) * 60000;
}
const elapsedMin = () => Math.floor((planMs() - leftMs()) / 60000);
// p.done: minutos deste foco já anotados em outra área (trocou a área com o relógio rodando)
const doneMin = () => p.done || 0;
// "over": o tempo do foco acabou e o relógio segue contando o extra até você concluir
const extraMs = () => (p.status === "over" ? Math.max(0, Date.now() - p.endsAt) : 0);
const extraMin = () => Math.floor(extraMs() / 60000);

/* ---------- transições ---------- */
function start() {
  unlockAudio();
  if (fc().aviso && "Notification" in window && Notification.permission === "default") Notification.requestPermission().catch(() => {});
  if (p.status === "pause") { p.endsAt = Date.now() + p.left; p.status = "run"; persist(); return; }
  p.plan = durMin(p.phase);
  p.endsAt = Date.now() + p.plan * 60000;
  p.startedAt = stamp(new Date());
  p.status = "run";
  persist();
}
/** ±minutos: parado muda a duração dos próximos focos; rodando ou pausado, mexe só na fase atual. */
function adjust(delta) {
  if (p.status === "idle") {
    if (p.phase !== "foco") return;
    p.dur = clamp(durMin("foco") + delta, 5, 240);
  } else if (p.status === "run" || p.status === "pause") {
    const done = Math.ceil((planMs() - leftMs()) / 60000);
    const plan = clamp(p.plan + delta, Math.max(1, done + 1), 240);
    const diff = (plan - p.plan) * 60000;
    if (!diff) return;
    p.plan = plan;
    if (p.status === "run") p.endsAt += diff; else p.left += diff;
  }
  persist(); paint();
}
function setDur(min) { if (p.status !== "idle" || p.phase !== "foco") return; p.dur = clamp(min, 1, 240); persist(); paint(); }

function pause() { p.left = Math.max(0, p.endsAt - Date.now()); p.status = "pause"; persist(); }
function toIdle(phase) { p.phase = phase; p.status = "idle"; p.plan = null; p.endsAt = null; p.left = null; p.startedAt = null; p.done = 0; }

function stop() {
  if (p.phase === "foco") {
    const m = elapsedMin() - doneMin();
    if (m >= 1) record({ min: m, plano: p.plan - doneMin() });
    else toast("Menos de um minuto: não entrou nas estatísticas.");
  }
  toIdle("foco"); persist(); paint();
}
function skip() {
  if (p.phase === "longa") p.cycle = 0;
  toIdle("foco"); persist(); paint();
}

/** Fecha a fase. `extra`: minutos além do plano que entram no bloco; `manual`: você concluiu agora. */
function finish({ extra = 0, manual = false } = {}) {
  const overdue = manual ? 0 : Date.now() - p.endsAt;
  const sound = !manual && !chimed(); // concluir à mão não apita; o som é do fim do tempo
  sched = null;
  const was = p.phase;
  if (was === "foco") {
    record({ min: p.plan + extra - doneMin(), plano: Math.max(1, p.plan - doneMin()) });
    p.cycle += 1;
    p.day = dayKey(new Date());
    toIdle(p.cycle >= fc().ciclos ? "longa" : "curta");
    notify(`Foco concluído. Hora da ${LABEL[p.phase].toLowerCase()} (${durMin(p.phase)} min).`, sound);
    if (fc().auto_pausa && overdue < 60000) start();
  } else {
    if (was === "longa") p.cycle = 0;
    toIdle("foco");
    notify("Pausa acabou. Bora para o próximo foco.", sound);
    if (fc().auto_foco && overdue < 60000) start();
  }
  persist(); paint();
}

/* ---------- registro no vault ---------- */
function record({ min, plano, area = p.area }) {
  p.pending.push({ inicio: p.startedAt || stamp(new Date(Date.now() - min * 60000)), min, plano, tarefa: p.task, area });
  persist();
  flush();
}
let flushing = false;
async function flush() {
  if (flushing || !p.pending.length) return;
  flushing = true;
  try {
    while (p.pending.length) {
      await api("/api/foco/registrar", p.pending[0]);
      p.pending.shift(); persist();
    }
    toast("Bloco anotado no vault.");
    await loadFoco();
  } catch (e) {
    toast(`Não consegui anotar no vault (tento de novo): ${e.message}`);
  } finally { flushing = false; }
}

/** Trocou a área no meio do foco: o que já passou fica na área anterior e o relógio segue na nova. */
function switchArea(area) {
  const before = p.area;
  p.area = area;
  const focusing = p.phase === "foco" && p.status !== "idle";
  const m = focusing ? (p.status === "over" ? p.plan + extraMin() : elapsedMin()) - doneMin() : 0;
  if (m >= 1 && before !== area) {
    record({ min: m, plano: Math.max(1, p.plan - doneMin()), area: before });
    p.done = doneMin() + m;
    p.startedAt = stamp(new Date());
    toast(`${fmtDur(m)} ficaram em ${areaName(before)}; agora conta em ${areaName(area)}.`);
  }
  persist(); paint();
}

/* ---------- concluir a tarefa no TickTick ---------- */
/** A tarefa do foco, se o nome bate com uma tarefa aberta do TickTick. */
const ttTask = () => (p.task?.trim() && ttByTitle.get(p.task.trim())) || null;

/** Fecha o bloco que estiver rodando (com o que já passou) e conclui a tarefa no TickTick. */
async function completeTask(btn) {
  const t = ttTask(); if (!t || !onComplete) return;
  if (p.phase === "foco" && p.status === "over") finish({ extra: extraMin(), manual: true });
  else if (p.phase === "foco" && p.status !== "idle") {
    const m = elapsedMin() - doneMin();
    if (m >= 1) { record({ min: m, plano: Math.max(1, p.plan - doneMin()) }); p.cycle += 1; p.day = dayKey(new Date()); }
    toIdle(p.cycle >= fc().ciclos ? "longa" : "curta");
  }
  persist(); paint();
  const ok = await onComplete({ id: t.id, projectId: t.projectId }, btn);
  if (ok) { if (p.task?.trim() === t.title.trim()) p.task = ""; ttByTitle.delete(t.title.trim()); persist(); }
  if (state.view === "foco") renderPicker();
  paint();
}

/* ---------- avisos ---------- */
function unlockAudio() {
  try { audio ||= new (window.AudioContext || window.webkitAudioContext)(); audio.resume?.(); } catch { audio = null; }
}
/** O arpejo do aviso, duas vezes, a partir de `t0` no relógio do AudioContext; devolve os osciladores. */
function chime(t0) {
  const nodes = [];
  [0, 0.28, 0.56, 1.3, 1.58, 1.86].forEach((dt, i) => {
    const o = audio.createOscillator(); const g = audio.createGain();
    o.frequency.value = i % 3 === 2 ? 1046 : 784; o.type = "sine";
    g.gain.setValueAtTime(0.0001, t0 + dt); g.gain.exponentialRampToValueAtTime(0.35, t0 + dt + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t0 + dt + 0.24);
    o.connect(g).connect(audio.destination); o.start(t0 + dt); o.stop(t0 + dt + 0.27);
    nodes.push(o);
  });
  return nodes;
}
function beep() {
  if (!fc().som || !audio) return;
  if (audio.state !== "running") audio.resume?.();
  chime(audio.currentTime + 0.05);
}
/** Agenda o som para o instante exato do fim: o navegador segura o setInterval de aba em segundo plano, o áudio não. */
function syncBeep() {
  const want = p.status === "run" && fc().som && audio?.state === "running" ? p.endsAt : null;
  if ((sched?.key ?? null) === want) return;
  sched?.nodes.forEach((o) => { try { o.stop(); o.disconnect(); } catch { /* já tocou */ } });
  sched = null;
  const ahead = want ? (want - Date.now()) / 1000 : 0;
  if (ahead > 0.3) sched = { key: want, nodes: chime(audio.currentTime + ahead) };
}
/** O som desta fase já saiu pelo agendamento? Então o aviso não toca de novo. */
const chimed = () => !!sched && sched.key === p.endsAt;
function notify(msg, sound = true) {
  if (sound) beep();
  toast(msg);
  if (fc().aviso && "Notification" in window && Notification.permission === "granted" && document.hidden) {
    try { new Notification("Hangar · Foco", { body: msg, tag: "hangar-pomo" }); } catch { /* sem aviso */ }
  }
}

/* ---------- relógio ---------- */
const mmss = (ms, round = Math.ceil) => { const s = round(ms / 1000); return `${pad(Math.floor(s / 60))}:${pad(s % 60)}`; };

function paint() {
  const left = leftMs();
  const active = p.status !== "idle";
  const over = p.status === "over";
  const clock = over ? `+${mmss(extraMs(), Math.floor)}` : mmss(left);
  const title = active ? `${p.status === "pause" ? "⏸ " : ""}${clock} · ${LABEL[p.phase]}` : state.baseTitle || document.title;
  if (title !== lastTitle) { document.title = title; lastTitle = title; }
  syncBeep();
  if (state.view !== "foco") return;
  $("#pomo-time").textContent = clock;
  $("#pomo-phase").textContent = LABEL[p.phase] + (p.status === "pause" ? " · pausado" : over ? " · tempo extra" : "");
  const frac = active ? 1 - left / planMs() : 0;
  $("#pomo-arc").style.strokeDashoffset = String(Math.round(1000 * (1 - frac)));
  $(".pomo").dataset.phase = p.phase;
  $(".pomo").dataset.status = p.status;
  const n = Math.max(1, fc().ciclos);
  $("#pomo-cycle").innerHTML = Array.from({ length: n }, (_, i) => `<i class="${i < p.cycle ? "on" : ""}"></i>`).join("");
  $("#pomo-cycle").setAttribute("aria-label", `${Math.min(p.cycle, n)} de ${n} focos até a pausa longa`);
  const main = $("#pomo-main");
  const lbl = over ? `Concluir (${p.plan + extraMin() - doneMin()} min)` : p.status === "run" ? "Pausar" : p.status === "pause" ? "Retomar" : p.phase === "foco" ? "Começar" : "Começar a pausa";
  if (main.dataset.lbl !== lbl) { main.innerHTML = `${lbl} <kbd>Espaço</kbd>`; main.dataset.lbl = lbl; }
  const dur = $("#pomo-dur");
  dur.hidden = over || (p.status === "idle" && p.phase !== "foco");
  $("#pomo-dur-v").textContent = `${p.status === "idle" ? durMin(p.phase) : p.plan} min`;
  const presets = p.status === "idle" ? [...new Set([fc().minutos, 25, 50, 90])].filter(Boolean).sort((a, b) => a - b) : [];
  const ph = presets.map((m) => `<button type="button" data-set="${m}" aria-pressed="${m === durMin("foco")}">${m}${m === fc().minutos ? " · padrão" : ""}</button>`).join("");
  if ($("#pomo-presets").dataset.h !== ph) { $("#pomo-presets").innerHTML = ph; $("#pomo-presets").dataset.h = ph; }
  const focusing = active && p.phase === "foco";
  $("#pomo-task-l").textContent = focusing ? "No que você está focando" : "No que vai focar";
  $("#pomo-task-h").hidden = !focusing;
  $("#pomo-stop").hidden = !(active && p.phase === "foco") || over;
  const plan = $("#pomo-plan");
  plan.hidden = !(over && extraMin() >= 1);
  if (!plan.hidden) plan.textContent = `Contar só os ${p.plan} min`;
  $("#pomo-skip").hidden = p.phase === "foco";
  $("#pomo-done").hidden = !ttTask();
  $("#pomo-status").textContent = p.pending.length ? `${p.pending.length} bloco(s) esperando para ir ao vault.` : "";
}

function overtime() {
  const sound = !chimed();
  sched = null;
  p.status = "over"; persist();
  notify(`Deu o tempo do foco (${p.plan} min). Sigo contando o extra; conclua quando parar.`, sound);
  paint();
}

function tick() {
  if (rollDay() && state.view === "foco") renderPicker();
  if (p.status === "run" && Date.now() >= p.endsAt) { if (p.phase === "foco" && fc().hora_extra !== false) overtime(); else finish(); }
  else paint();
}

/* ---------- estatísticas ---------- */
export async function loadFoco() {
  if (!state.cfg?.foco?.ativo) return;
  try { state.foco = await api("/api/foco"); } catch (e) { state.foco = { error: e.message }; }
  if (state.view === "foco") renderFoco();
}

const areaName = (id) => (id ? state.cfg.areas.find((a) => a.id === id)?.nome || id : "Sem área");

function renderStats() {
  const s = state.foco;
  if (!s || s.error) { $("#fbars").innerHTML = `<p class="empty">${esc(s?.error || "Lendo…")}</p>`; return; }
  const meta = fc().meta_diaria;
  $("#fs-hoje").innerHTML = `${s.hoje.blocos}<small>${meta ? ` / ${meta}` : ""}</small>`;
  $("#fs-min").textContent = fmtDur(s.hoje.min);
  $("#fs-semana").innerHTML = `${fmtDur(s.semana)}${s.semana_passada ? `<small>passada ${fmtDur(s.semana_passada)}</small>` : ""}`;
  $("#fs-seq").textContent = `${s.sequencia} ${s.sequencia === 1 ? "dia" : "dias"}`;
  $("#foco-file").textContent = s.arquivo;

  const goal = meta * (p.dur || fc().minutos);
  const max = Math.max(goal, ...s.serie.map((d) => d.min), 30);
  const today = dayKey(new Date());
  $("#fbars").setAttribute("aria-label", `Minutos de foco nos últimos ${s.serie.length} dias; hoje ${s.hoje.min} min.`);
  $("#fbars").style.setProperty("--goal-n", String(goal / max));
  $("#fbars").innerHTML = (goal ? `<span class="fgoal" aria-hidden="true"><span>meta ${fmtDur(goal)}</span></span>` : "") + s.serie.map((d, i) => {
    const dt = new Date(d.date + "T12:00");
    const lab = d.date === today ? "hoje" : i % 7 === 0 ? shortDate(dt) : "";
    return `<div class="fcol${d.date === today ? " is-today" : ""}" data-i="${i}"><span class="fbar" style="--h:${(d.min / max) * 100}%"></span><span class="fx">${lab}</span></div>`;
  }).join("");
  $("#ftable").innerHTML = `<table><thead><tr><th>Dia</th><th>Minutos</th><th>Blocos</th></tr></thead><tbody>${[...s.serie].reverse().filter((d) => d.min).map((d) => {
    const dt = new Date(d.date + "T12:00"); return `<tr><td>${WDS[dt.getDay()]} ${shortDate(dt)}</td><td class="num">${d.min}</td><td class="num">${d.blocos}</td></tr>`;
  }).join("") || `<tr><td colspan="3" class="empty">Nenhum bloco ainda.</td></tr>`}</tbody></table>`;

  const amax = Math.max(1, ...s.areas.map((a) => Math.max(a.min, a.antes)));
  $("#fareas").innerHTML = s.areas.length ? s.areas.map((a) => `<div class="hb hb-sem" title="${esc(areaName(a.area))}: ${fmtDur(a.min)} nesta semana, ${fmtDur(a.antes)} na passada"><span>${esc(areaName(a.area))}</span>
    <span class="hb-track"><span class="hb-fill" style="width:${(a.min / amax) * 100}%;background:${a.area ? areaColor(a.area) : "var(--color-ink-2)"}"></span><span class="hb-prev" style="left:${(a.antes / amax) * 100}%" aria-hidden="true"></span></span>
    <span class="hb-v num">${a.min ? fmtDur(a.min) : "–"}<small>${a.antes ? `passada ${fmtDur(a.antes)}` : "passada –"}</small></span></div>`).join("")
    : `<p class="empty">Os blocos com área desta semana e da passada aparecem aqui.</p>`;

  $("#c-fhoje").textContent = s.hoje.itens.length || "";
  if ($("#fhoje .fedit")) return; // editando um bloco: não apaga o formulário
  $("#fhoje").innerHTML = s.hoje.itens.length ? [...s.hoje.itens].reverse().map((e) => `<li class="row${e.done ? "" : " is-cut"}" data-at="${esc(e.date)}T${esc(e.at)}"><div><p class="row-title">${esc(e.text || "Foco sem nome")}</p>
    <p class="row-meta"><span class="num">${esc(e.at)}</span><span class="num">${e.done ? `${e.min} min${e.extra ? ` · +${e.extra} além do plano` : ""}` : `${e.min} de ${e.plan} min · interrompido`}</span>${e.area ? `<span class="tag" style="color:${areaColor(e.area)}">${esc(e.area)}</span>` : ""}</p></div>
    <div class="frow-tools"><button type="button" class="btn btn-text btn-sm" data-fedit>Editar</button></div></li>`).join("")
    : `<li class="empty">Nenhum bloco hoje ainda.</li>`;
}

/* ---------- editar um bloco anotado ---------- */
function editForm(e) {
  const areas = `<option value="">Sem área</option>` + (state.cfg?.areas || []).map((a) => `<option value="${esc(a.id)}"${a.id === e.area ? " selected" : ""}>${esc(a.nome)}</option>`).join("");
  return `<form class="fedit">
    <label>Começou às <input name="at" type="time" value="${esc(e.at)}" required class="num"></label>
    <label>Minutos <input name="min" type="number" min="1" max="240" value="${e.min}" required class="num"></label>
    <label>Planejado <input name="plano" type="number" min="1" max="240" value="${e.plan}" required class="num"></label>
    <label class="wide">No que foi <input name="tarefa" list="pomo-tasks" value="${esc(e.text || "")}" autocomplete="off"></label>
    <label class="wide">Área <select name="area">${areas}</select></label>
    <div class="fedit-act">
      <button type="button" class="btn btn-text btn-sm btn-danger" data-fdel>Apagar</button>
      <button type="button" class="btn btn-ghost btn-sm" data-fcancel>Cancelar</button>
      <button type="submit" class="btn btn-primary btn-sm">Salvar</button>
    </div></form>`;
}
async function saveBlock(url, body, btn, msg) {
  btn.setAttribute("aria-busy", "true");
  try { await api(url, body); toast(msg); $("#fhoje").innerHTML = ""; await loadFoco(); }
  catch (err) { toast(err.message); }
  finally { btn.removeAttribute("aria-busy"); }
}
function bindEdit() {
  const list = $("#fhoje");
  list.addEventListener("click", (ev) => {
    const li = ev.target.closest("li[data-at]"); if (!li) return;
    if (ev.target.closest("[data-fedit]")) {
      list.querySelectorAll(".fedit").forEach((f) => f.remove());
      const [date, at] = li.dataset.at.split("T");
      const e = state.foco?.hoje?.itens.find((x) => x.date === date && x.at === at); if (!e) return;
      li.insertAdjacentHTML("beforeend", editForm(e));
      li.querySelector(".fedit [name=min]").focus();
    } else if (ev.target.closest("[data-fcancel]")) {
      li.querySelector(".fedit").remove(); renderStats();
    } else if (ev.target.closest("[data-fdel]")) {
      const b = ev.target.closest("[data-fdel]");
      if (!b.dataset.armed) { b.dataset.armed = "1"; b.textContent = "Apagar mesmo?"; return; }
      saveBlock("/api/foco/apagar", { de: li.dataset.at }, b, "Bloco apagado da nota.");
    }
  });
  list.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const f = ev.target; const li = f.closest("li[data-at]");
    const date = li.dataset.at.split("T")[0];
    saveBlock("/api/foco/editar", { de: li.dataset.at, inicio: `${date}T${f.at.value}`, min: Number(f.min.value), plano: Number(f.plano.value), tarefa: f.tarefa.value, area: f.area.value },
      f.querySelector("button[type=submit]"), "Bloco corrigido na nota.");
  });
}

function renderPicker() {
  const sel = $("#pomo-area");
  const opts = `<option value="">Sem área</option>` + (state.cfg?.areas || []).map((a) => `<option value="${esc(a.id)}">${esc(a.nome)}</option>`).join("");
  if (sel.dataset.opts !== opts) { sel.innerHTML = opts; sel.dataset.opts = opts; $("#pomo-add-area").innerHTML = opts; }
  sel.value = p.area || "";
  const input = $("#pomo-task");
  if (document.activeElement !== input) input.value = p.task || "";
  const { now, late } = state.src.ticktick?.data ? candidates() : { now: [], late: [] };
  const soltas = (state.vault?.pendencias || []).filter((x) => !x.done).map((x) => x.text);
  ttByTitle = new Map((state.src.ticktick?.data?.tasks || []).filter((t) => !t.done).map((t) => [t.title.trim(), t]));
  const titles = [...new Set([...now, ...late, ...(tt() ? undated().map((x) => x.t) : [])].map((t) => t.title).concat(soltas))].slice(0, 40);
  $("#pomo-tasks").innerHTML = titles.map((t) => `<option value="${esc(t)}"></option>`).join("");
}

export function renderFoco() {
  renderPicker();
  renderStats();
  paint();
}

export function bindFoco({ complete } = {}) {
  onComplete = complete;
  // o navegador só libera o áudio depois de um gesto: qualquer clique ou tecla na página serve
  const wake = () => { unlockAudio(); setTimeout(paint, 50); };
  document.addEventListener("pointerdown", wake);
  document.addEventListener("keydown", wake);
  $("#pomo-done").addEventListener("click", (e) => completeTask(e.currentTarget));
  $("#pomo-main").addEventListener("click", () => {
    if (p.status === "over") return finish({ extra: extraMin(), manual: true });
    if (p.status === "run") pause(); else start();
    paint();
  });
  $("#pomo-plan").addEventListener("click", () => finish({ manual: true }));
  $("#pomo-dur").addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    if (b.dataset.dur) adjust(Number(b.dataset.dur)); else if (b.dataset.set) setDur(Number(b.dataset.set));
  });
  bindEdit();
  $("#pomo-add").addEventListener("toggle", () => { const f = $("#pomo-add-f"); if (!f.fim.value) f.fim.value = hm(new Date()); });
  $("#pomo-add-f").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = e.currentTarget; const min = Math.round(Number(f.min.value));
    if (!(min >= 1 && min <= 240)) { toast("Entre 1 e 240 minutos."); return; }
    const [h, m] = (f.fim.value || hm(new Date())).split(":").map(Number);
    const end = new Date(); end.setHours(h, m, 0, 0);
    const btn = f.querySelector("button[type=submit]"); btn.setAttribute("aria-busy", "true");
    try {
      const r = await api("/api/foco/registrar", { inicio: stamp(new Date(end - min * 60000)), min, plano: min, tarefa: f.tarefa.value, area: f.area.value });
      if (r?.result === false) toast("Já tem um bloco começando nesse minuto.");
      else { toast(`${min} min anotados no vault.`); f.tarefa.value = ""; f.fim.value = ""; await loadFoco(); }
    } catch (err) { toast(err.message); } finally { btn.removeAttribute("aria-busy"); }
  });
  $("#pomo-stop").addEventListener("click", stop);
  $("#pomo-skip").addEventListener("click", skip);
  $("#pomo-task").addEventListener("input", (e) => { p.task = e.target.value; persist(); paint(); });
  $("#pomo-area").addEventListener("change", (e) => switchArea(e.target.value));
  $("#pomo-what").addEventListener("submit", (e) => { e.preventDefault(); $("#pomo-main").click(); });
  document.addEventListener("keydown", (e) => {
    if (state.view !== "foco" || e.key !== " " || e.ctrlKey || e.metaKey || e.altKey || e.target.closest("input, textarea, select, button, a")) return;
    e.preventDefault(); $("#pomo-main").click();
  });
  // outra aba mexeu no relógio
  window.addEventListener("storage", (e) => { if (e.key === "hangar:" + KEY) { p = load(); paint(); } });
  const tip = $("#tip");
  $("#fbars").addEventListener("pointermove", (e) => {
    const col = e.target.closest(".fcol"); const d = col && state.foco?.serie?.[Number(col.dataset.i)];
    if (!d) { tip.hidden = true; return; }
    const dt = new Date(d.date + "T12:00");
    tip.innerHTML = `<b>${WDS[dt.getDay()]} ${shortDate(dt)}</b><span>${fmtDur(d.min)} de foco</span><span>${d.blocos} ${d.blocos === 1 ? "bloco completo" : "blocos completos"}</span>`;
    tip.hidden = false;
    const x = Math.min(e.clientX + 14, innerWidth - tip.offsetWidth - 8);
    tip.style.transform = `translate(${x}px, ${e.clientY + 14}px)`;
  });
  $("#fbars").addEventListener("pointerleave", () => { tip.hidden = true; });
  setInterval(tick, 500);
  setInterval(flush, 30000);
  tick(); flush();
}
