'use strict';
/* Atendimento Geus - painel estático.
   Lê somente arquivos CSV já gravados (nenhuma chave de API passa por aqui).
   Nomes de campos preservados: data, login, ligacoes_recebidas, conversas_finalizadas,
   nome, incluir, atualizado_em, mes, linhas. */
(() => {

const CONFIG = {
  arquivoAtendentes: 'atendentes.csv',
  arquivoAtualizacao: 'ultima_atualizacao.csv',
  arquivoMeses: 'meses.csv',            // lista de meses coletados (gerada por coleta.py)
  prefixoMes: 'por_atendente_',        // por_atendente_AAAA-MM.csv
  prefixoHorario: 'por_atendente_horario_', // por_atendente_horario_AAAA-MM.csv (faixas de 15 min, para o filtro de horário)
  passoHorarioMin: 15,
  mesesExtras: [],                      // ex.: ['2026-10'] para somar meses anteriores ao do ultima_atualizacao.csv
  recarregarACadaMs: 5 * 60 * 1000,     // confere se há coleta nova
  avisoAtrasoHoras: 26,                 // acima disso o painel avisa que o dado está velho
  chaveTema: 'geus-tema',
};

const MEDIDAS = {
  lig:  { campo: 'ligacoes_recebidas',    nome: 'Ligações recebidas',    cls: 'lig' },
  conv: { campo: 'conversas_finalizadas', nome: 'Conversas finalizadas', cls: 'conv' },
};
const SEMANA = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
const SEMANA_LONGA = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado'];
const ORDEM_SEMANA = [1, 2, 3, 4, 5, 6, 0];

/* ---------- utilitários ---------- */
const $ = (sel, raiz = document) => raiz.querySelector(sel);
const $$ = (sel, raiz = document) => Array.from(raiz.querySelectorAll(sel));
const fmtInt = new Intl.NumberFormat('pt-BR');
const fmtDec = new Intl.NumberFormat('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const fmtCompacto = (n) => n >= 10000
  ? new Intl.NumberFormat('pt-BR', { notation: 'compact', maximumFractionDigits: 1 }).format(n)
  : fmtInt.format(n);
const plural = (n, um, varios) => `${fmtInt.format(n)} ${n === 1 ? um : varios}`;

function h(tag, attrs = {}, ...filhos) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const f of filhos.flat()) if (f != null) e.append(f.nodeType ? f : document.createTextNode(String(f)));
  return e;
}
const NS = 'http://www.w3.org/2000/svg';
function s(tag, attrs = {}, ...filhos) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'text') e.textContent = v; else e.setAttribute(k, v);
  }
  for (const f of filhos.flat()) if (f != null) e.append(f.nodeType ? f : document.createTextNode(String(f)));
  return e;
}

/* datas como texto AAAA-MM-DD (compara por ordem alfabética; aritmética em UTC para não mudar de dia) */
const paraData = (iso) => { const [y, m, d] = iso.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); };
const paraISO = (dt) => dt.toISOString().slice(0, 10);
const somaDias = (iso, n) => { const d = paraData(iso); d.setUTCDate(d.getUTCDate() + n); return paraISO(d); };
const listaDias = (a, b) => { const o = []; for (let x = a; x <= b; x = somaDias(x, 1)) o.push(x); return o; };
const fmtDM = (iso) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
const fmtDMA = (iso) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
const diaSemana = (iso) => paraData(iso).getUTCDay();
const ehData = (t) => /^\d{4}-\d{2}-\d{2}$/.test(t) && paraISO(paraData(t)) === t;

function escala(v) {            // teto "redondo" e passo do eixo y (≈4 intervalos)
  if (!(v > 0)) return { max: 4, step: 1 };
  const bruto = v / 4, e = 10 ** Math.floor(Math.log10(bruto)), f = bruto / e;
  const passo = (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * e;
  return { max: Math.ceil(v / passo) * passo, step: passo };
}

/* ---------- leitura de CSV ---------- */
class ErroCarga extends Error {
  constructor(tipo, arquivo, extra) { super(tipo); this.tipo = tipo; this.arquivo = arquivo; this.extra = extra; }
}
async function lerTexto(arquivo) {
  let r;
  try { r = await fetch(`${arquivo}?_=${Date.now()}`, { cache: 'no-store' }); }
  catch (_) { throw new ErroCarga('rede', arquivo); }
  if (r.status === 401) { location.replace('/login'); throw new ErroCarga('sessao', arquivo); }  // sessão expirada
  if (!r.ok) throw new ErroCarga('http', arquivo, r.status);
  return r.text();
}
function parseCSV(texto, arquivo, obrigatorias) {
  texto = texto.replace(/^﻿/, '');
  const primeira = texto.split(/\r?\n/, 1)[0] || '';
  const delim = (primeira.match(/;/g) || []).length >= (primeira.match(/,/g) || []).length && primeira.includes(';') ? ';' : ',';
  const linhas = []; let campo = '', linha = [], aspas = false;
  for (let i = 0; i < texto.length; i++) {
    const c = texto[i];
    if (aspas) {
      if (c === '"') { if (texto[i + 1] === '"') { campo += '"'; i++; } else aspas = false; } else campo += c;
    } else if (c === '"') aspas = true;
    else if (c === delim) { linha.push(campo); campo = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && texto[i + 1] === '\n') i++;
      linha.push(campo); campo = '';
      if (linha.some((x) => x.trim() !== '')) linhas.push(linha);
      linha = [];
    } else campo += c;
  }
  linha.push(campo); if (linha.some((x) => x.trim() !== '')) linhas.push(linha);
  if (!linhas.length) throw new ErroCarga('vazio', arquivo);
  const cab = linhas[0].map((x) => x.trim().toLowerCase());
  const falta = obrigatorias.filter((c) => !cab.includes(c));
  if (falta.length) throw new ErroCarga('colunas', arquivo, falta.join(', '));
  return linhas.slice(1).map((l) => Object.fromEntries(cab.map((c, i) => [c, (l[i] ?? '').trim()])));
}

/* ---------- estado ---------- */
const E = {
  dados: null,            // { linhas, atendentes, min, max, diasTodos }
  atualizacao: null,      // { atualizado_em, mes, linhas }
  ini: null, fim: null,
  hIni: 0, hFim: 1440,    // filtro de horário em minutos do dia; 0 a 1440 = todos os horários
  cacheHorario: null,
  sel: new Set(),         // chaves (login em minúsculas) selecionadas
  presetClicado: 'total',
  tabelaGlobal: false,
  tabelaCard: {},
  avisosCarga: [],
  carregando: false,
  largura: 0,
};

/* ---------- carga de dados ---------- */
async function carregarDados() {
  const avisos = [];
  const txtAtu = await lerTexto(CONFIG.arquivoAtualizacao);
  const atu = parseCSV(txtAtu, CONFIG.arquivoAtualizacao, ['atualizado_em', 'mes', 'linhas'])[0];
  if (!atu) throw new ErroCarga('vazio', CONFIG.arquivoAtualizacao);

  let incluidas = [], excluidas = new Set(), temLista = true;
  try {
    const lista = parseCSV(await lerTexto(CONFIG.arquivoAtendentes), CONFIG.arquivoAtendentes, ['login', 'nome', 'incluir']);
    for (const a of lista) {
      const chave = a.login.toLowerCase();
      if (!chave) continue;
      if (a.incluir.toLowerCase() === 'sim') incluidas.push({ chave, login: a.login, nome: a.nome || a.login, extra: false });
      else excluidas.add(chave);
    }
  } catch (e) {
    if (!(e instanceof ErroCarga)) throw e;
    temLista = false;
    avisos.push(`Não consegui ler ${CONFIG.arquivoAtendentes}. Os nomes aparecem como login e atendentes sem registro não são listadas.`);
  }

  let listaMeses = [];
  try { listaMeses = parseCSV(await lerTexto(CONFIG.arquivoMeses), CONFIG.arquivoMeses, ['mes']).map((r) => r.mes); }
  catch (e) { if (!(e instanceof ErroCarga)) throw e; }
  const meses = [...new Set([...listaMeses, ...CONFIG.mesesExtras, atu.mes])].filter((m) => /^\d{4}-\d{2}$/.test(m)).sort().slice(-13);
  const linhas = []; let invalidas = 0;
  for (const mes of meses) {
    const arq = `${CONFIG.prefixoMes}${mes}.csv`;
    let brutas;
    try { brutas = parseCSV(await lerTexto(arq), arq, ['data', 'login', 'ligacoes_recebidas', 'conversas_finalizadas']); }
    catch (e) {
      if (e instanceof ErroCarga && mes !== atu.mes) { avisos.push(`Mês ${mes} não foi carregado: ${descreverErro(e).texto}`); continue; }
      throw e;
    }
    for (const r of brutas) {
      const lig = Number(r.ligacoes_recebidas), conv = Number(r.conversas_finalizadas), chave = r.login.toLowerCase();
      if (!ehData(r.data) || !chave || !Number.isFinite(lig) || !Number.isFinite(conv) || lig < 0 || conv < 0) { invalidas++; continue; }
      if (excluidas.has(chave)) continue;
      linhas.push({ data: r.data, chave, login: r.login, lig, conv });
    }
  }
  if (invalidas) avisos.push(`${plural(invalidas, 'linha foi ignorada', 'linhas foram ignoradas')} por data ou número inválido.`);
  if (!linhas.length) throw new ErroCarga('vazio', `${CONFIG.prefixoMes}${atu.mes}.csv`);

  const conhecidas = new Set(incluidas.map((a) => a.chave));
  const extras = new Map();
  for (const l of linhas) if (!conhecidas.has(l.chave) && !extras.has(l.chave)) extras.set(l.chave, { chave: l.chave, login: l.login, nome: l.login, extra: true });
  if (extras.size && temLista) avisos.push(`Login sem cadastro em ${CONFIG.arquivoAtendentes}: ${[...extras.values()].map((a) => a.login).join(', ')}.`);
  const atendentes = [...incluidas, ...extras.values()];

  const datas = linhas.map((l) => l.data).sort();
  const min = datas[0], max = datas[datas.length - 1];

  // Detalhe por horário (opcional): só é usado quando o filtro de horário está ligado.
  const horas = [], diasComHora = new Set(); let invalidasHora = 0;
  for (const mes of meses) {
    const arq = `${CONFIG.prefixoHorario}${mes}.csv`;
    let brutas;
    try { brutas = parseCSV(await lerTexto(arq), arq, ['data', 'hora', 'login', 'ligacoes_recebidas', 'conversas_finalizadas']); }
    catch (e) { if (e instanceof ErroCarga && e.tipo !== 'sessao') continue; throw e; }
    for (const r of brutas) {
      const lig = Number(r.ligacoes_recebidas), conv = Number(r.conversas_finalizadas), chave = r.login.toLowerCase();
      const hm = /^(\d{2}):(\d{2})$/.exec(r.hora), min = hm ? +hm[1] * 60 + +hm[2] : NaN;
      if (!ehData(r.data) || !chave || !(min >= 0 && min < 1440) || !Number.isFinite(lig) || !Number.isFinite(conv) || lig < 0 || conv < 0) { invalidasHora++; continue; }
      diasComHora.add(r.data);
      if (excluidas.has(chave)) continue;
      horas.push({ data: r.data, min, chave, login: r.login, lig, conv });
    }
  }
  if (invalidasHora) avisos.push(`${plural(invalidasHora, 'linha por horário foi ignorada', 'linhas por horário foram ignoradas')} por data, hora ou número inválido.`);
  return { atu, avisos, dados: { linhas, atendentes, min, max, diasTodos: listaDias(min, max), horas, diasComHora } };
}

function descreverErro(e) {
  if (!(e instanceof ErroCarga)) return { titulo: 'Algo deu errado', texto: 'Erro inesperado ao montar o painel. Atualize a página; se continuar, avise quem mantém o painel.' };
  const a = e.arquivo;
  if (e.tipo === 'rede') {
    if (location.protocol === 'file:') return {
      titulo: 'Abra o painel por um servidor local',
      texto: 'O navegador não deixa uma página aberta como arquivo ler os CSV. Na pasta do painel, rode: python3 servir.py e acesse http://127.0.0.1:8000',
    };
    return { titulo: `Não consegui ler ${a}`, texto: 'Confira se o servidor do painel está no ar e a conexão está funcionando.' };
  }
  if (e.tipo === 'http' && e.extra === 404) return { titulo: `${a} não encontrado`, texto: 'Rode coleta.py para gerar o arquivo e tente de novo.' };
  if (e.tipo === 'http') return { titulo: `Erro ${e.extra} ao ler ${a}`, texto: 'O servidor respondeu com erro. Tente de novo em instantes.' };
  if (e.tipo === 'colunas') return { titulo: `${a} está com colunas diferentes do esperado`, texto: `Faltam: ${e.extra}. Gere o arquivo de novo com coleta.py.` };
  if (e.tipo === 'vazio') return { titulo: `${a} está sem dados`, texto: 'O arquivo existe, mas não tem nenhuma linha. Rode coleta.py e tente de novo.' };
  return { titulo: 'Algo deu errado', texto: 'Tente de novo.' };
}

/* ---------- avisos e cabeçalho ---------- */
function iconeAviso(tipo) {
  return tipo === 'erro'
    ? s('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, s('circle', { cx: 12, cy: 12, r: 9.5, class: 'ic-erro' }), s('path', { d: 'm8.5 8.5 7 7m0-7-7 7', class: 'ic-traco' }))
    : s('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, s('path', { d: 'M12 3.2 22 20.6H2L12 3.2Z', class: 'ic-aviso' }), s('path', { d: 'M12 9.5v5M12 17.4h.01', class: 'ic-traco' }));
}
function mostrarAvisos(erro) {
  const host = $('#avisos'); host.replaceChildren();
  if (erro) {
    const d = descreverErro(erro);
    host.append(h('div', { class: 'aviso erro', role: 'alert' }, iconeAviso('erro'),
      h('div', {}, h('strong', { text: d.titulo }), h('p', { text: d.texto }),
        h('button', { type: 'button', class: 'btn-texto', text: 'Tentar de novo', onclick: () => recarregar(true) }))));
  }
  for (const t of E.avisosCarga) {
    host.append(h('div', { class: 'aviso', role: 'status' }, iconeAviso('aviso'), h('div', {}, h('p', { text: t }))));
  }
}
function atualizarCabecalho() {
  const el = $('#atualizado'); el.replaceChildren();
  const a = E.atualizacao; if (!a) { el.textContent = 'Sem data de atualização.'; return; }
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(a.atualizado_em);
  if (!m) { el.textContent = `Dados atualizados em ${a.atualizado_em}`; return; }
  el.append(`Dados atualizados em ${m[3]}/${m[2]}/${m[1]} às ${m[4]}:${m[5]}`);
  const horas = (Date.now() - new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]).getTime()) / 36e5;
  if (horas > CONFIG.avisoAtrasoHoras) {
    const dias = Math.floor(horas / 24);
    el.append(h('span', { class: 'selo-atraso' }, iconeAviso('aviso'),
      dias >= 1 ? `Desatualizado: última coleta há ${plural(dias, 'dia', 'dias')}` : `Desatualizado: última coleta há ${Math.floor(horas)} h`));
  }
}

/* ---------- período ---------- */
const PRESETS = ['dia', 'semana', 'mes', 'total'];
function faixaPreset(p) {
  const { min, max } = E.dados;
  if (p === 'dia') return [max, max];
  if (p === 'semana') return [somaDias(max, -6) < min ? min : somaDias(max, -6), max];
  if (p === 'mes') { const p1 = `${max.slice(0, 8)}01`; return [p1 < min ? min : p1, max]; }
  return [min, max];
}
function presetAtivo() {
  const bate = (p) => { const [a, b] = faixaPreset(p); return a === E.ini && b === E.fim; };
  if (E.presetClicado && bate(E.presetClicado)) return E.presetClicado;
  return PRESETS.find(bate) || null;
}
function definirPeriodo(ini, fim, preset = null) {
  const { min, max } = E.dados;
  ini = ini < min ? min : ini > max ? max : ini;
  fim = fim < min ? min : fim > max ? max : fim;
  if (ini > fim) [ini, fim] = [fim, ini];
  E.ini = ini; E.fim = fim; E.presetClicado = preset;
  renderTudo();
}
function atualizarControles() {
  const { min, max, diasTodos } = E.dados;
  const ativo = presetAtivo();
  for (const b of $$('#presets button')) {
    const p = b.dataset.preset, [a, c] = faixaPreset(p);
    b.setAttribute('aria-pressed', String(p === ativo));
    b.title = a === c ? fmtDMA(a) : `${fmtDMA(a)} a ${fmtDMA(c)}`;
  }
  const fi = $('#f-ini'), ff = $('#f-fim');
  fi.min = ff.min = min; fi.max = ff.max = max; fi.value = E.ini; ff.value = E.fim;
  const n = diasTodos.length, si = $('#s-ini'), sf = $('#s-fim');
  si.max = sf.max = String(Math.max(n - 1, 0));
  const ii = diasTodos.indexOf(E.ini), jj = diasTodos.indexOf(E.fim);
  si.value = String(ii); sf.value = String(jj);
  si.setAttribute('aria-valuetext', fmtDMA(E.ini)); sf.setAttribute('aria-valuetext', fmtDMA(E.fim));
  $('#slider').classList.toggle('desativado', n < 2);
  si.disabled = sf.disabled = n < 2;
  const den = Math.max(n - 1, 1), faixa = $('#slider-faixa');
  faixa.style.left = `${(ii / den) * 100}%`; faixa.style.width = `${((jj - ii) / den) * 100}%`;
  // resumo e lista de atendentes
  const total = E.dados.atendentes.length, qtd = E.sel.size;
  $('#at-resumo').textContent = qtd === total ? 'Todas as atendentes'
    : qtd === 0 ? 'Nenhuma atendente'
    : qtd === 1 ? E.dados.atendentes.find((a) => E.sel.has(a.chave)).nome : `${qtd} de ${total} atendentes`;
  for (const cb of $$('#at-lista input')) cb.checked = E.sel.has(cb.value);
  $('#h-ini').value = horarioAtivo() ? fmtHM(E.hIni) : '';
  $('#h-fim').value = horarioAtivo() ? fmtHM(E.hFim) : '';
  $('#h-limpar').disabled = !horarioAtivo();
  $('#f-limpar').disabled = E.ini === min && E.fim === max && qtd === total && !horarioAtivo();
  $('#at-todas').textContent = qtd === total ? 'Desmarcar todas' : 'Marcar todas';
}
function montarListaAtendentes() {
  const lista = $('#at-lista'); lista.replaceChildren();
  for (const a of E.dados.atendentes) {
    const cb = h('input', { type: 'checkbox', value: a.chave });
    cb.addEventListener('change', () => { cb.checked ? E.sel.add(a.chave) : E.sel.delete(a.chave); renderTudo(); });
    lista.append(h('label', {}, cb, h('span', { text: a.nome })));
  }
}

/* ---------- filtro de horário ----------
   Sem filtro: usa os totais por dia (exatamente como antes).
   Com filtro: soma as faixas de 15 min dentro do horário e gera as mesmas linhas atendente-dia,
   que passam pelas mesmas fórmulas. Faixa noturna (ex.: 22:00 até 02:00): a parte depois da
   meia-noite conta no dia em que o turno começou. */
const fmtHM = (m) => `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const horarioAtivo = () => !(E.hIni === 0 && E.hFim === 1440);
function linhasAtivas() {
  if (!horarioAtivo()) return E.dados.linhas;
  const chave = `${E.hIni}-${E.hFim}`;
  if (E.cacheHorario && E.cacheHorario.dados === E.dados && E.cacheHorario.chave === chave) return E.cacheHorario.linhas;
  const noturno = E.hIni > E.hFim, soma = new Map();
  for (const r of E.dados.horas) {
    const dentro = noturno ? (r.min >= E.hIni || r.min < E.hFim) : (r.min >= E.hIni && r.min < E.hFim);
    if (!dentro) continue;
    const data = noturno && r.min < E.hFim ? somaDias(r.data, -1) : r.data;
    const k = `${data}|${r.chave}`;
    const l = soma.get(k) || { data, chave: r.chave, login: r.login, lig: 0, conv: 0 };
    l.lig += r.lig; l.conv += r.conv; soma.set(k, l);
  }
  const conhecidas = new Set(E.dados.atendentes.map((a) => a.chave));
  const linhas = [...soma.values()].filter((l) => (l.lig > 0 || l.conv > 0) && conhecidas.has(l.chave));
  E.cacheHorario = { dados: E.dados, chave, linhas };
  return linhas;
}
function avisoHorario() {
  const host = $('#avisos'); let el = $('#aviso-horario');
  let faltam = 0;
  if (horarioAtivo()) {
    const dias = new Set(E.dados.linhas.filter((l) => l.data >= E.ini && l.data <= E.fim).map((l) => l.data));
    for (const d of dias) if (!E.dados.diasComHora.has(d)) faltam++;
  }
  if (!faltam) { if (el) el.remove(); return; }
  if (!el) { el = h('div', { class: 'aviso', role: 'status', id: 'aviso-horario' }); host.append(el); }
  el.replaceChildren(iconeAviso('aviso'), h('div', {},
    h('strong', { text: `${plural(faltam, 'dia do período não tem', 'dias do período não têm')} detalhe por horário` }),
    h('p', { text: 'Esses dias ficam fora dos números com filtro de horário. Para incluí-los, rode coleta.py --mes AAAA-MM no servidor.' })));
}

/* ---------- agregação (sempre refeita a partir dos totais; médias nunca são somadas) ---------- */
function agregar() {
  const porDia = new Map(), porAt = new Map();
  for (const a of E.dados.atendentes) porAt.set(a.chave, { lig: 0, conv: 0, dias: new Set() });
  let lig = 0, conv = 0, reg = 0;
  for (const r of linhasAtivas()) {
    if (r.data < E.ini || r.data > E.fim || !E.sel.has(r.chave)) continue;
    const d = porDia.get(r.data) || { lig: 0, conv: 0, n: 0 };
    d.lig += r.lig; d.conv += r.conv; d.n++; porDia.set(r.data, d);
    const p = porAt.get(r.chave); p.lig += r.lig; p.conv += r.conv; p.dias.add(r.data);
    lig += r.lig; conv += r.conv; reg++;
  }
  const semana = Array.from({ length: 7 }, () => ({ lig: 0, conv: 0, dias: 0 }));
  for (const [iso, d] of porDia) { const w = semana[diaSemana(iso)]; w.lig += d.lig; w.conv += d.conv; w.dias++; }
  return { dias: listaDias(E.ini, E.fim), porDia, porAt, lig, conv, reg, semana };
}

/* ---------- tooltip ---------- */
const dica = $('#dica');
function mostrarDica(x, y, titulo, linhas, nota) {
  dica.replaceChildren(h('div', { class: 'dica-titulo', text: titulo }));
  for (const l of linhas) dica.append(h('div', { class: 'dica-linha' },
    l.tipo ? h('span', { class: `${l.forma === 'quad' ? 'chave-quad' : 'chave-linha'} k-${l.tipo}` }) : null,
    h('strong', { text: l.valor }), h('span', { class: 'rot', text: l.rotulo })));
  if (nota) dica.append(h('div', { class: 'dica-nota', text: nota }));
  dica.hidden = false;
  const w = dica.offsetWidth, hh = dica.offsetHeight;
  let left = x + 14, top = y - hh - 12;
  if (left + w > innerWidth - 8) left = x - w - 14;
  if (left < 8) left = 8;
  if (top < 8) top = y + 16;
  dica.style.left = `${left}px`; dica.style.top = `${top}px`;
}
const esconderDica = () => { dica.hidden = true; };
function dicaNoElemento(el, titulo, linhas, nota) {
  const r = el.getBoundingClientRect();
  mostrarDica(r.left + r.width / 2, r.top, titulo, linhas, nota);
}

/* ---------- visões em tabela ---------- */
function montarTabela(legenda, cols, linhas, rodape) {
  return h('table', {},
    h('caption', { class: 'so-leitor', text: legenda }),
    h('thead', {}, h('tr', {}, cols.map((c) => h('th', { scope: 'col', text: c })))),
    h('tbody', {}, linhas.map((l) => h('tr', {}, l.map((c, i) => h('td', { class: c === 'sem registro' ? 'sem' : null, text: c }))))),
    rodape ? h('tfoot', {}, h('tr', {}, rodape.map((c) => h('td', { text: c })))) : null);
}
function aplicarVisao(card, tabelaPronta) {
  const id = card.dataset.card, ver = E.tabelaGlobal || E.tabelaCard[id];
  const plot = $('[data-plot]', card), wrap = $('[data-tabela]', card), btn = $('.tab-btn', card), leg = $('[data-legenda]', card);
  plot.hidden = !!ver; wrap.hidden = !ver; if (leg) leg.hidden = !!ver;
  btn.setAttribute('aria-pressed', String(!!ver));
  const rot = ver ? 'Ver como gráfico' : 'Ver como tabela';
  btn.setAttribute('aria-label', rot); btn.title = rot;
  wrap.replaceChildren(tabelaPronta);
}
function vazioCard(host, msg) {
  host.replaceChildren(h('div', { class: 'vazio' }, h('p', { text: msg }),
    h('button', { type: 'button', class: 'btn-texto', text: 'Mostrar o período completo', onclick: () => { definirPeriodo(E.dados.min, E.dados.max, 'total'); } })));
}
function legendaCard(card, itens, forma) {
  const host = $('[data-legenda]', card); if (!host) return;
  host.replaceChildren(...itens.map((i) => h('span', {}, h('span', { class: `${forma === 'quad' ? 'chave-quad' : 'chave-linha'} k-${i.cls}` }), i.nome)));
}

/* ---------- indicadores com sparkline ---------- */
function sparkline(host, pontos, dias, cls) {
  host.replaceChildren();
  if (pontos.length < 2) return;
  const w = host.clientWidth || 240, hh = 56, mx = 10, mt = 8, mb = 8;
  const vs = pontos.map((p) => p.v), lo = Math.min(...vs), hi = Math.max(...vs), faixa = hi - lo || 1;
  const n = dias.length, X = (i) => mx + (i * (w - 2 * mx)) / Math.max(n - 1, 1);
  const Y = (v) => hh - mb - ((v - lo) / faixa) * (hh - mt - mb);
  const d = pontos.map((p, k) => `${k ? 'L' : 'M'}${X(p.i).toFixed(1)},${Y(p.v).toFixed(1)}`).join('');
  const ult = pontos[pontos.length - 1];
  host.append(s('svg', { width: w, height: hh, viewBox: `0 0 ${w} ${hh}`, 'aria-hidden': 'true', focusable: 'false' },
    s('path', { d, class: `l-${cls}` }), s('circle', { cx: X(ult.i), cy: Y(ult.v), r: 4, class: `p-${cls}` })));
}
function renderKPIs(A) {
  const idx = new Map(A.dias.map((d, i) => [d, i]));
  const serie = (fn) => A.dias.filter((d) => A.porDia.has(d)).map((d) => ({ i: idx.get(d), v: fn(A.porDia.get(d)) }));
  const dias = A.porDia.size, vazio = A.reg === 0;
  const defs = [
    ['#kpi-lig', vazio ? '—' : fmtCompacto(A.lig), vazio ? 'sem registro no período' : `em ${plural(dias, 'dia com registro', 'dias com registro')}`, serie((d) => d.lig), 'lig'],
    ['#kpi-conv', vazio ? '—' : fmtCompacto(A.conv), vazio ? 'sem registro no período' : `em ${plural(dias, 'dia com registro', 'dias com registro')}`, serie((d) => d.conv), 'conv'],
    ['#kpi-lig-med', vazio ? '—' : fmtDec.format(A.lig / A.reg), vazio ? 'sem registro no período' : `média de ${plural(A.reg, 'registro', 'registros')} atendente-dia`, serie((d) => d.lig / d.n), 'lig'],
    ['#kpi-conv-med', vazio ? '—' : fmtDec.format(A.conv / A.reg), vazio ? 'sem registro no período' : `média de ${plural(A.reg, 'registro', 'registros')} atendente-dia`, serie((d) => d.conv / d.n), 'conv'],
  ];
  for (const [sel, valor, sub, pontos, cls] of defs) {
    const k = $(sel); $('[data-v]', k).textContent = valor; $('[data-s]', k).textContent = sub;
    sparkline($('[data-spark]', k), pontos, A.dias, cls);
  }
}

/* ---------- barras por atendente ---------- */
function renderBarras(cardSel, medida, A) {
  const card = $(cardSel), host = $('[data-plot]', card), m = MEDIDAS[medida];
  const itens = E.dados.atendentes.filter((a) => E.sel.has(a.chave)).map((a) => {
    const p = A.porAt.get(a.chave); return { a, valor: p[medida], dias: p.dias.size, reg: p.dias.size > 0 };
  }).sort((x, y) => (y.reg - x.reg) || (y.valor - x.valor) || x.a.nome.localeCompare(y.a.nome, 'pt-BR'));
  const legenda = `${m.nome} por atendente, de ${fmtDMA(E.ini)} a ${fmtDMA(E.fim)}`;
  const tabela = montarTabela(legenda, ['Atendente', m.nome, 'Dias com registro'],
    itens.map((i) => [i.a.nome, i.reg ? fmtInt.format(i.valor) : 'sem registro', i.reg ? fmtInt.format(i.dias) : 'sem registro']),
    itens.some((i) => i.reg) ? ['Total', fmtInt.format(itens.reduce((t, i) => t + i.valor, 0)), ''] : null);
  aplicarVisao(card, tabela);
  if (!itens.length) { host.replaceChildren(h('div', { class: 'vazio' }, h('p', { text: 'Nenhuma atendente selecionada. Marque ao menos uma no filtro.' }))); return; }
  const max = Math.max(1, ...itens.map((i) => i.valor));
  const lista = h('div', { class: 'barras', role: 'list', 'aria-label': legenda });
  for (const i of itens) {
    const barra = i.reg ? h('div', { class: `b-barra m-${medida}` }) : null;
    if (barra) barra.style.width = `max(3px, calc((100% - 52px) * ${i.valor / max}))`;
    const linha = h('div', { class: 'b-linha', role: 'listitem', tabindex: 0,
      'aria-label': i.reg ? `${i.a.nome}: ${fmtInt.format(i.valor)} ${m.nome.toLowerCase()} em ${plural(i.dias, 'dia', 'dias')}` : `${i.a.nome}: sem registro no período` },
      h('span', { class: 'b-nome', text: i.a.nome, title: i.a.nome }),
      h('div', { class: 'b-trilho' }, barra, h('span', { class: i.reg ? 'b-valor' : 'b-valor sem', text: i.reg ? fmtInt.format(i.valor) : 'sem registro' })));
    const linhasDica = i.reg ? [{ tipo: medida, forma: 'quad', valor: fmtInt.format(i.valor), rotulo: m.nome.toLowerCase() }, { valor: fmtInt.format(i.dias), rotulo: i.dias === 1 ? 'dia com registro' : 'dias com registro' }] : [];
    const nota = i.reg ? null : 'Sem registro no período: não é o mesmo que zero.';
    linha.addEventListener('pointermove', (ev) => mostrarDica(ev.clientX, ev.clientY, i.a.nome, linhasDica, nota));
    linha.addEventListener('pointerleave', esconderDica);
    linha.addEventListener('focus', () => dicaNoElemento(linha, i.a.nome, linhasDica, nota));
    linha.addEventListener('blur', esconderDica);
    lista.append(linha);
  }
  host.replaceChildren(lista);
}

/* ---------- colunas por dia da semana (média por dia com registro) ---------- */
function topoArredondado(x, y, w, hh, r) {
  r = Math.min(r, hh, w / 2);
  return `M${x},${y + hh}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + hh}Z`;
}
function renderSemana(A) {
  const card = $('#card-semana'), host = $('[data-plot]', card);
  legendaCard(card, [MEDIDAS.lig, MEDIDAS.conv], 'quad');
  const med = (w, k) => (w.dias ? w[k] / w.dias : null);
  const cats = ORDEM_SEMANA.map((d) => ({ d, w: A.semana[d] }));
  const tabela = montarTabela(`Média por dia da semana, de ${fmtDMA(E.ini)} a ${fmtDMA(E.fim)}`,
    ['Dia da semana', 'Ligações recebidas (média/dia)', 'Conversas finalizadas (média/dia)', 'Dias com registro'],
    cats.map(({ d, w }) => [SEMANA_LONGA[d], w.dias ? fmtDec.format(med(w, 'lig')) : 'sem registro', w.dias ? fmtDec.format(med(w, 'conv')) : 'sem registro', w.dias ? fmtInt.format(w.dias) : 'sem registro']));
  aplicarVisao(card, tabela);
  if (A.reg === 0) { vazioCard(host, 'Sem registro neste período e para estas atendentes.'); return; }
  const W = host.clientWidth || 520, H = 236, m = { t: 22, r: 8, b: 28, l: 40 };
  const pw = W - m.l - m.r, ph = H - m.t - m.b;
  const topo = Math.max(...cats.map(({ w }) => Math.max(med(w, 'lig') || 0, med(w, 'conv') || 0)));
  const esc = escala(topo), Y = (v) => m.t + ph - (v / esc.max) * ph;
  const banda = pw / 7, larg = Math.min(24, (banda * 0.7 - 2) / 2);
  const svg = s('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: 'img',
    'aria-label': `Colunas agrupadas: média de ligações recebidas e de conversas finalizadas por dia da semana. Veja a tabela para os valores.` });
  for (let v = 0; v <= esc.max + 1e-9; v += esc.step) {
    svg.append(s('line', { x1: m.l, x2: W - m.r, y1: Y(v), y2: Y(v), class: v === 0 ? 'g-base' : 'g-grade' }),
      s('text', { x: m.l - 8, y: Y(v) + 4, 'text-anchor': 'end', class: 'rot-eixo', text: fmtInt.format(v) }));
  }
  const maiores = {};
  for (const k of ['lig', 'conv']) { let b = -1; cats.forEach(({ w }, i) => { const v = med(w, k); if (v != null && v > (maiores[k]?.v ?? -1)) maiores[k] = { i, v }; }); }
  const marcas = [];
  cats.forEach(({ d, w }, i) => {
    const cx = m.l + banda * i + banda / 2;
    svg.append(s('text', { x: cx, y: H - 8, 'text-anchor': 'middle', class: 'rot-eixo', text: SEMANA[d] }));
    const grupo = [];
    [['lig', cx - larg / 2 - 1], ['conv', cx + larg / 2 + 1]].forEach(([k, xc]) => {
      const v = med(w, k); if (v == null) return;
      const alt = Math.max((v / esc.max) * ph, 2);
      const b = s('path', { d: topoArredondado(xc - larg / 2, m.t + ph - alt, larg, alt, 4), class: `m-${k}` });
      svg.append(b); grupo.push(b);
      if (maiores[k] && maiores[k].i === i) svg.append(s('text', { x: xc, y: Y(v) - 6, 'text-anchor': 'middle', class: 'rot-valor', text: fmtInt.format(Math.round(v)) }));
    });
    const linhasDica = w.dias ? [
      { tipo: 'lig', forma: 'quad', valor: fmtDec.format(med(w, 'lig')), rotulo: 'ligações recebidas por dia' },
      { tipo: 'conv', forma: 'quad', valor: fmtDec.format(med(w, 'conv')), rotulo: 'conversas finalizadas por dia' },
      { valor: fmtInt.format(w.dias), rotulo: w.dias === 1 ? 'dia com registro' : 'dias com registro' }] : [];
    const nota = w.dias ? null : 'Sem registro neste dia da semana.';
    const alvo = s('rect', { x: m.l + banda * i, y: m.t, width: banda, height: ph + 20, class: 'alvo', tabindex: 0,
      'aria-label': w.dias ? `${SEMANA_LONGA[d]}: média de ${fmtDec.format(med(w, 'lig'))} ligações e ${fmtDec.format(med(w, 'conv'))} conversas por dia, em ${plural(w.dias, 'dia', 'dias')}` : `${SEMANA_LONGA[d]}: sem registro` });
    const marcar = (on) => grupo.forEach((g) => g.classList.toggle('col-sel', on));
    alvo.addEventListener('pointermove', (ev) => { marcar(true); mostrarDica(ev.clientX, ev.clientY, SEMANA_LONGA[d], linhasDica, nota); });
    alvo.addEventListener('pointerleave', () => { marcar(false); esconderDica(); });
    alvo.addEventListener('focus', () => { marcar(true); dicaNoElemento(alvo, SEMANA_LONGA[d], linhasDica, nota); });
    alvo.addEventListener('blur', () => { marcar(false); esconderDica(); });
    marcas.push(alvo);
  });
  marcas.forEach((a) => svg.append(a));
  host.replaceChildren(svg);
}

/* ---------- linhas por dia ---------- */
function renderDia(A) {
  const card = $('#card-dia'), host = $('[data-plot]', card);
  legendaCard(card, [MEDIDAS.lig, MEDIDAS.conv], 'linha');
  const tabela = montarTabela(`Ligações e conversas por dia, de ${fmtDMA(E.ini)} a ${fmtDMA(E.fim)}`,
    ['Data', 'Ligações recebidas', 'Conversas finalizadas'],
    A.dias.map((d) => { const v = A.porDia.get(d); const dow = SEMANA[diaSemana(d)]; return [`${fmtDM(d)} (${dow})`, v ? fmtInt.format(v.lig) : 'sem registro', v ? fmtInt.format(v.conv) : 'sem registro']; }),
    A.reg ? ['Total', fmtInt.format(A.lig), fmtInt.format(A.conv)] : null);
  aplicarVisao(card, tabela);
  if (A.reg === 0) { vazioCard(host, 'Sem registro neste período e para estas atendentes.'); return; }
  const W = host.clientWidth || 640, H = Math.round(Math.min(310, Math.max(230, W * 0.42))), m = { t: 14, r: 46, b: 28, l: 40 };
  const pw = W - m.l - m.r, ph = H - m.t - m.b, n = A.dias.length;
  const X = (i) => (n === 1 ? m.l + pw / 2 : m.l + (i * pw) / (n - 1));
  let topo = 0; for (const v of A.porDia.values()) topo = Math.max(topo, v.lig, v.conv);
  const esc = escala(topo), Y = (v) => m.t + ph - (v / esc.max) * ph;
  const svg = s('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: 'img', tabindex: 0,
    'aria-label': `Linhas: ligações recebidas e conversas finalizadas por dia, de ${fmtDMA(E.ini)} a ${fmtDMA(E.fim)}. Use as setas para percorrer os dias ou abra a tabela.` });
  for (let v = 0; v <= esc.max + 1e-9; v += esc.step) {
    svg.append(s('line', { x1: m.l, x2: W - m.r, y1: Y(v), y2: Y(v), class: v === 0 ? 'g-base' : 'g-grade' }),
      s('text', { x: m.l - 8, y: Y(v) + 4, 'text-anchor': 'end', class: 'rot-eixo', text: fmtInt.format(v) }));
  }
  const passo = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(pw / 64))));
  A.dias.forEach((d, i) => { if (i % passo === 0 || n === 1) svg.append(s('text', { x: X(i), y: H - 8, 'text-anchor': 'middle', class: 'rot-eixo', text: fmtDM(d) })); });
  const fins = [];
  for (const k of ['lig', 'conv']) {
    const pts = A.dias.map((d, i) => ({ i, v: A.porDia.get(d)?.[k] })).filter((p) => p.v != null);
    if (pts.length > 1) {
      svg.append(s('path', { d: `M${X(pts[0].i)},${Y(0)}` + pts.map((p) => `L${X(p.i)},${Y(p.v)}`).join('') + `L${X(pts[pts.length - 1].i)},${Y(0)}Z`, class: `a-${k}` }),
        s('path', { d: pts.map((p, j) => `${j ? 'L' : 'M'}${X(p.i).toFixed(1)},${Y(p.v).toFixed(1)}`).join(''), class: `l-${k}` }));
    }
    const u = pts[pts.length - 1];
    svg.append(s('circle', { cx: X(u.i), cy: Y(u.v), r: 4, class: `p-${k}` }));
    fins.push({ k, x: X(u.i), y: Y(u.v), v: u.v });
  }
  if (Math.abs(fins[0].y - fins[1].y) >= 14) for (const f of fins) svg.append(s('text', { x: f.x + 10, y: f.y + 4, class: 'rot-valor', text: fmtInt.format(f.v) }));
  const mira = s('line', { y1: m.t, y2: m.t + ph, class: 'g-mira' }); mira.style.display = 'none';
  const pH = { lig: s('circle', { r: 4, class: 'p-lig' }), conv: s('circle', { r: 4, class: 'p-conv' }) };
  for (const c of Object.values(pH)) c.style.display = 'none';
  svg.append(mira, pH.lig, pH.conv);
  let atual = -1;
  const mostrar = (i, cx, cy) => {
    atual = i; const d = A.dias[i], v = A.porDia.get(d);
    mira.setAttribute('x1', X(i)); mira.setAttribute('x2', X(i)); mira.style.display = '';
    for (const k of ['lig', 'conv']) { const c = pH[k]; if (v) { c.setAttribute('cx', X(i)); c.setAttribute('cy', Y(v[k])); c.style.display = ''; } else c.style.display = 'none'; }
    const t = `${fmtDMA(d)} (${SEMANA_LONGA[diaSemana(d)]})`;
    const r = svg.getBoundingClientRect(), px = cx ?? r.left + X(i), py = cy ?? r.top + m.t + 10;
    if (v) mostrarDica(px, py, t, [
      { tipo: 'lig', valor: fmtInt.format(v.lig), rotulo: 'ligações recebidas' },
      { tipo: 'conv', valor: fmtInt.format(v.conv), rotulo: 'conversas finalizadas' },
      { valor: fmtInt.format(v.n), rotulo: v.n === 1 ? 'atendente com registro' : 'atendentes com registro' }]);
    else mostrarDica(px, py, t, [], 'Sem registro neste dia (domingo, feriado ou coleta pendente). Não é zero.');
  };
  const sair = () => { atual = -1; mira.style.display = 'none'; pH.lig.style.display = pH.conv.style.display = 'none'; esconderDica(); };
  const alvo = s('rect', { x: m.l, y: m.t, width: pw, height: ph, class: 'alvo' });
  alvo.addEventListener('pointermove', (ev) => {
    const r = svg.getBoundingClientRect(); const i = n === 1 ? 0 : Math.round(((ev.clientX - r.left - m.l) / pw) * (n - 1));
    mostrar(Math.min(n - 1, Math.max(0, i)), ev.clientX, ev.clientY);
  });
  alvo.addEventListener('pointerleave', sair);
  svg.addEventListener('keydown', (ev) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(ev.key)) return;
    ev.preventDefault();
    const i = ev.key === 'Home' ? 0 : ev.key === 'End' ? n - 1 : Math.min(n - 1, Math.max(0, (atual < 0 ? (ev.key === 'ArrowRight' ? -1 : n) : atual) + (ev.key === 'ArrowRight' ? 1 : -1)));
    mostrar(i);
  });
  svg.addEventListener('blur', sair);
  svg.append(alvo);
  host.replaceChildren(svg);
}

/* ---------- tabela por atendente ---------- */
function renderTabelaAtendentes(A) {
  const host = $('[data-tabela-at]');
  const itens = E.dados.atendentes.filter((a) => E.sel.has(a.chave)).map((a) => ({ a, p: A.porAt.get(a.chave) }))
    .map((x) => ({ ...x, reg: x.p.dias.size > 0 }))
    .sort((x, y) => (y.reg - x.reg) || (y.p.lig - x.p.lig) || x.a.nome.localeCompare(y.a.nome, 'pt-BR'));
  if (!itens.length) { host.replaceChildren(h('div', { class: 'vazio' }, h('p', { text: 'Nenhuma atendente selecionada. Marque ao menos uma no filtro.' }))); return; }
  const linhas = itens.map(({ a, p, reg }) => [a.nome, reg ? fmtInt.format(p.lig) : 'sem registro', reg ? fmtInt.format(p.conv) : 'sem registro', reg ? fmtInt.format(p.dias.size) : 'sem registro']);
  host.replaceChildren(montarTabela(`Totais por atendente, de ${fmtDMA(E.ini)} a ${fmtDMA(E.fim)}`,
    ['Atendente', 'Ligações recebidas', 'Conversas finalizadas', 'Dias com registro'], linhas,
    A.reg ? ['Total', fmtInt.format(A.lig), fmtInt.format(A.conv), fmtInt.format(A.porDia.size)] : null));
}

/* ---------- orquestração ---------- */
function renderTudo() {
  if (!E.dados) return;
  esconderDica();
  atualizarControles();
  const A = agregar();
  renderKPIs(A);
  renderBarras('#card-lig-at', 'lig', A);
  renderBarras('#card-conv-at', 'conv', A);
  renderSemana(A);
  renderDia(A);
  renderTabelaAtendentes(A);
  avisoHorario();
  E.largura = $('#grade').clientWidth;
}
function renderRodape() {
  const { min, max, linhas } = E.dados;
  $('#rodape').textContent = `Dados de ${fmtDMA(min)} a ${fmtDMA(max)}, ${fmtInt.format(linhas.length)} linhas lidas. Dias sem linha (domingos, feriados, coleta pendente) ficam em branco: não contam como zero.`;
}

async function recarregar(manual = false) {
  if (E.carregando) return;
  E.carregando = true;
  const grade = $('#grade');
  grade.setAttribute('aria-busy', 'true');
  if (E.dados) grade.classList.add('recarregando');
  else for (const p of $$('[data-plot]')) p.replaceChildren(h('div', { class: 'carregando' }, h('p', { text: 'Carregando dados…' })));
  try {
    const r = await carregarDados();
    const antes = E.dados;
    const seguiaTotal = antes && E.ini === antes.min && E.fim === antes.max;
    const todas = !antes || E.sel.size === antes.atendentes.length;
    E.dados = r.dados; E.atualizacao = r.atu; E.avisosCarga = r.avisos;
    const chaves = new Set(r.dados.atendentes.map((a) => a.chave));
    E.sel = todas ? new Set(chaves) : new Set([...E.sel].filter((c) => chaves.has(c)));
    if (!antes || seguiaTotal) { E.ini = r.dados.min; E.fim = r.dados.max; E.presetClicado = 'total'; }
    else { E.ini = E.ini < r.dados.min ? r.dados.min : E.ini; E.fim = E.fim > r.dados.max ? r.dados.max : E.fim; if (E.ini > E.fim) { E.ini = r.dados.min; E.fim = r.dados.max; } }
    montarListaAtendentes();
    mostrarAvisos(null); atualizarCabecalho(); renderRodape(); renderTudo();
  } catch (e) {
    if (!(e instanceof ErroCarga)) console.error(e);
    if (!E.dados) {
      for (const p of $$('[data-plot]')) p.replaceChildren(h('div', { class: 'vazio' }, h('p', { text: 'Sem dados para mostrar.' })));
      $('#atualizado').textContent = 'Não foi possível carregar os dados.';
    } else {
      $('#atualizado').append(' (a atualização falhou; mostrando os dados anteriores)');
    }
    E.avisosCarga = []; mostrarAvisos(e);
  } finally {
    E.carregando = false; grade.classList.remove('recarregando'); grade.setAttribute('aria-busy', 'false');
  }
}

/* confere se há coleta nova sem recarregar tudo */
async function conferirAtualizacao() {
  if (document.visibilityState !== 'visible' || E.carregando || !E.atualizacao) return;
  try {
    const atu = parseCSV(await lerTexto(CONFIG.arquivoAtualizacao), CONFIG.arquivoAtualizacao, ['atualizado_em', 'mes', 'linhas'])[0];
    if (atu && (atu.atualizado_em !== E.atualizacao.atualizado_em || atu.linhas !== E.atualizacao.linhas || atu.mes !== E.atualizacao.mes)) recarregar();
    else atualizarCabecalho();
  } catch (_) { /* tenta de novo no próximo ciclo */ }
}

/* ---------- interações da página ---------- */
function fecharPops(exceto) {
  for (const [btn, pop] of [['#menu-btn', '#menu'], ['#at-btn', '#at-pop']]) {
    if (exceto === pop) continue;
    $(pop).hidden = true; $(btn).setAttribute('aria-expanded', 'false');
  }
}
function ligarPop(btn, pop) {
  $(btn).addEventListener('click', () => {
    const abrir = $(pop).hidden; fecharPops(pop);
    $(pop).hidden = !abrir; $(btn).setAttribute('aria-expanded', String(abrir));
    if (abrir) { const f = $('input, button', $(pop)); if (f) f.focus(); }
  });
}
function aplicarTema(v) {
  const r = document.documentElement;
  if (v === 'light' || v === 'dark') r.setAttribute('data-theme', v); else r.removeAttribute('data-theme');
  for (const rd of $$('input[name="tema"]')) rd.checked = rd.value === (v === 'light' || v === 'dark' ? v : 'auto');
}
function guardar(chave, valor) { try { localStorage.setItem(chave, valor); } catch (_) { /* sem armazenamento: tudo bem */ } }
function ler(chave) { try { return localStorage.getItem(chave); } catch (_) { return null; } }

function ligarEventos() {
  for (const b of $$('#presets button')) b.addEventListener('click', () => { const [a, c] = faixaPreset(b.dataset.preset); definirPeriodo(a, c, b.dataset.preset); });
  const dataValida = (v) => ehData(v) ? v : null;
  $('#f-ini').addEventListener('change', (ev) => { const v = dataValida(ev.target.value); if (!v) { atualizarControles(); return; } definirPeriodo(v, E.fim > v ? E.fim : v); });
  $('#f-fim').addEventListener('change', (ev) => { const v = dataValida(ev.target.value); if (!v) { atualizarControles(); return; } definirPeriodo(E.ini < v ? E.ini : v, v); });
  const sl = (qual) => (ev) => {
    const dias = E.dados.diasTodos, si = $('#s-ini'), sf = $('#s-fim');
    let a = +si.value, b = +sf.value;
    if (qual === 'ini' && a > b) a = b; if (qual === 'fim' && b < a) b = a;
    definirPeriodo(dias[a], dias[b]);
  };
  $('#s-ini').addEventListener('input', sl('ini')); $('#s-fim').addEventListener('input', sl('fim'));
  $('#f-limpar').addEventListener('click', () => { E.sel = new Set(E.dados.atendentes.map((a) => a.chave)); E.hIni = 0; E.hFim = 1440; definirPeriodo(E.dados.min, E.dados.max, 'total'); });
  // filtro de horário: arredonda para a grade de 15 min (início para baixo, fim para cima)
  const passo = CONFIG.passoHorarioMin;
  const lerHora = (v) => { const m = /^(\d{2}):(\d{2})/.exec(v || ''); return m ? +m[1] * 60 + +m[2] : null; };
  const mudarHorario = () => {
    if (!E.dados) return;
    const a = lerHora($('#h-ini').value), b = lerHora($('#h-fim').value);
    if (a === null && b === null) { E.hIni = 0; E.hFim = 1440; renderTudo(); return; }
    const ini = a === null ? 0 : Math.floor(a / passo) * passo;
    let fim = b === null ? 1440 : Math.ceil(b / passo) * passo;
    if (fim === 0 || fim > 1440) fim = 1440;                   // "até 00:00" = até o fim do dia
    if (ini === fim || (ini === 0 && fim === 1440)) { E.hIni = 0; E.hFim = 1440; renderTudo(); return; }
    E.hIni = ini; E.hFim = fim;
    renderTudo();
  };
  $('#h-ini').addEventListener('change', mudarHorario); $('#h-fim').addEventListener('change', mudarHorario);
  $('#h-limpar').addEventListener('click', () => { E.hIni = 0; E.hFim = 1440; renderTudo(); });
  $('#btn-sair').addEventListener('click', async () => {
    try { await fetch('/logout', { method: 'POST', cache: 'no-store' }); } catch (_) { /* sai mesmo assim */ }
    location.replace('/login');
  });
  $('#at-todas').addEventListener('click', () => {
    E.sel = E.sel.size === E.dados.atendentes.length ? new Set() : new Set(E.dados.atendentes.map((a) => a.chave)); renderTudo();
  });
  ligarPop('#menu-btn', '#menu'); ligarPop('#at-btn', '#at-pop');
  document.addEventListener('click', (ev) => { if (!ev.target.closest('.pop-wrap')) fecharPops(); });
  document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') { const abertoBtn = $('#menu-btn[aria-expanded="true"], #at-btn[aria-expanded="true"]'); fecharPops(); if (abertoBtn) abertoBtn.focus(); } });
  for (const rd of $$('input[name="tema"]')) rd.addEventListener('change', () => { aplicarTema(rd.value); guardar(CONFIG.chaveTema, rd.value); });
  $('#opt-textura').addEventListener('change', (ev) => { document.documentElement.classList.toggle('textura', ev.target.checked); guardar('geus-textura', ev.target.checked ? '1' : '0'); });
  $('#opt-tabelas').addEventListener('change', (ev) => { E.tabelaGlobal = ev.target.checked; renderTudo(); });
  $('#btn-atualizar').addEventListener('click', () => { fecharPops(); recarregar(true); });
  for (const card of $$('[data-card]')) $('.tab-btn', card).addEventListener('click', () => { E.tabelaCard[card.dataset.card] = !E.tabelaCard[card.dataset.card]; renderTudo(); });

  const ir = (el) => { el.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' }); el.focus({ preventScroll: true }); };
  const marcarNav = (id) => { for (const b of $$('.rail-btn')) b.toggleAttribute('aria-current', b.id === id); for (const b of $$('.rail-btn')) if (b.id === id) b.setAttribute('aria-current', 'true'); };
  $('#nav-inicio').addEventListener('click', () => { marcarNav('nav-inicio'); ir($('#topo')); });
  $('#nav-tabela').addEventListener('click', () => { marcarNav('nav-tabela'); ir($('#card-tabela')); });
  $('#nav-filtros').addEventListener('click', () => { marcarNav('nav-filtros'); $('#filtros').scrollIntoView({ block: 'center' }); $('#f-ini').focus({ preventScroll: true }); });
  $('#nav-sobre').addEventListener('click', () => $('#sobre').showModal());

  let quadro = 0;
  new ResizeObserver(() => {
    const larg = $('#grade').clientWidth;
    if (!E.dados || larg === E.largura) return;
    cancelAnimationFrame(quadro); quadro = requestAnimationFrame(renderTudo);
  }).observe($('#grade'));
}

function iniciar() {
  const tema = ler(CONFIG.chaveTema); if (tema) aplicarTema(tema);
  if (ler('geus-textura') === '1') { document.documentElement.classList.add('textura'); $('#opt-textura').checked = true; }
  ligarEventos();
  recarregar();
  setInterval(conferirAtualizacao, CONFIG.recarregarACadaMs);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') conferirAtualizacao(); });
}
iniciar();

})();
