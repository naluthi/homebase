// Live health of the Pi: processor, memory, temperature, storage, network, power, services.
import { api, state, on } from './api.js';
import { h, icon, bytes, duration, ago } from './dom.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

function sparkline() {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 100 30');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('class', 'spark');
  const area = document.createElementNS(SVG_NS, 'path');
  const line = document.createElementNS(SVG_NS, 'path');
  area.setAttribute('class', 'area');
  line.setAttribute('class', 'line');
  svg.append(area, line);
  svg.update = (values, min, max) => {
    const pts = values.filter((v) => v != null);
    if (pts.length < 2) return;
    const step = 100 / (pts.length - 1);
    const d = pts.map((v, i) => `${i ? 'L' : 'M'}${(i * step).toFixed(2)} ${(28 - 26 * Math.min(1, Math.max(0, (v - min) / (max - min)))).toFixed(2)}`).join(' ');
    line.setAttribute('d', d);
    area.setAttribute('d', `${d} L100 30 L0 30 Z`);
  };
  return svg;
}

function bar(pct, still = false) {
  const fill = h('i');
  const el = h('div', { class: 'bar' + (pct >= 95 ? ' bad' : pct >= 85 ? ' warn' : '') }, fill);
  if (still) fill.style.transition = 'none';
  fill.style.width = `${Math.min(100, Math.max(0, pct))}%`;
  el.set = (value) => {
    fill.style.width = `${Math.min(100, Math.max(0, value))}%`;
    el.className = 'bar' + (value >= 95 ? ' bad' : value >= 85 ? ' warn' : '');
  };
  return el;
}

function card(iconName, title, ...kids) {
  return h('div', { class: 'card' }, h('h3', null, icon(iconName), title), ...kids);
}

function rate(n) {
  return `${bytes(n)}/s`;
}

export function mount(root) {
  const cpuBig = h('div', { class: 'big' }), cpuSpark = sparkline(), cores = h('div', { class: 'cores' }), load = h('p', { class: 'hint' });
  const memBig = h('div', { class: 'big' }), memBar = bar(0), memSpark = sparkline(), memNote = h('p', { class: 'hint' });
  const tempBig = h('div', { class: 'big' }), tempSpark = sparkline(), tempNote = h('p', { class: 'hint' });
  const disksBox = h('div'), netBox = h('div', { class: 'list' }), netBig = h('div', { class: 'big' });
  const powerBox = h('div'), hostBox = h('dl', { class: 'kv' }), servicesBox = h('div', { class: 'list' }), auditBox = h('div', { class: 'list' });

  root.className = '';
  root.replaceChildren(
    h('div', { class: 'page-head' }, h('div', null, h('h1', null, 'System'), h('p', { class: 'sub' }, 'Live health of the Raspberry Pi and the apps on it.'))),
    h('div', { class: 'cards' },
      card('cpu', 'Processor', cpuBig, cpuSpark, cores, load),
      card('memory', 'Memory', memBig, h('div', { class: 'row' }, h('div', { class: 'grow' }, memBar)), memSpark, memNote),
      card('temp', 'Temperature', tempBig, tempSpark, tempNote),
      card('disk', 'Storage', disksBox),
      h('div', { class: 'card span-2' }, h('h3', null, icon('server'), 'Apps and services'), servicesBox),
      h('div', { class: 'card span-2' }, h('h3', null, icon('clock'), 'Recent activity'), auditBox),
      card('globe', 'Network', netBig, netBox),
      card('power', 'Power', powerBox),
      card('info', 'This device', hostBox)));

  const coreBars = [];

  function paint() {
    const s = state.system;
    if (!s) return;
    cpuBig.replaceChildren(`${Math.round(s.cpu)}`, h('small', null, '%'));
    if (coreBars.length !== s.cores.length) {
      coreBars.length = 0;
      s.cores.forEach(() => coreBars.push(bar(0)));
      cores.replaceChildren(...coreBars);
    }
    s.cores.forEach((v, i) => coreBars[i].set(v));
    load.textContent = `Load average ${s.load.join(' · ')} over 1, 5 and 15 minutes`;

    const memPct = s.mem.total ? 100 * s.mem.used / s.mem.total : 0;
    memBig.replaceChildren(bytes(s.mem.used), h('small', null, `of ${bytes(s.mem.total)}`));
    memBar.set(memPct);
    memNote.textContent = s.mem.swapTotal ? `Swap: ${bytes(s.mem.swapUsed)} of ${bytes(s.mem.swapTotal)} used` : 'No swap configured';

    tempBig.replaceChildren(s.temp == null ? '–' : `${s.temp.toFixed(1)}`, h('small', null, '°C'));
    tempNote.textContent = s.temp == null ? '' : s.temp >= 80 ? 'Hot: the Pi slows itself down at 80°C. Check cooling.' : s.temp >= 70 ? 'Warm. A fan or better airflow would help.' : 'Comfortable.';

    if (s.history) {
      cpuSpark.update(s.history.map((r) => r[1]), 0, 100);
      memSpark.update(s.history.map((r) => r[2]), 0, 100);
      tempSpark.update(s.history.map((r) => r[3]), 30, 90);
    }

    disksBox.replaceChildren(...s.disks.map((d) => {
      const pct = 100 * d.used / d.total;
      return h('div', { class: 'disk' },
        h('div', { class: 'row' }, h('b', null, d.mount), h('span', { class: 'muted' }, `${bytes(d.free)} free of ${bytes(d.total)}`)),
        bar(pct, true));
    }));

    netBig.replaceChildren(`↓ ${rate(s.net.rx)}`, h('small', null, `↑ ${rate(s.net.tx)}`));
    if (s.addresses) {
      netBox.replaceChildren(...s.addresses.map((a) => h('div', { class: 'list-row' },
        h('span', { class: 'dot ' + (a.up ? 'up' : '') }), h('span', null, a.name), h('span', { class: 'end mono' }, a.ips.join(', ')))));
    }

    const p = s.power || {};
    const amps = p.supplyMa ? p.supplyMa / 1000 : null;
    const lines = [];
    const line = (level, text) => lines.push(h('div', { class: 'list-row' }, h('span', { class: 'dot ' + level }), h('span', null, text)));
    if (amps != null) line(amps >= 5 ? 'up' : 'down', amps >= 5 ? `Power supply: ${amps}A (full power)` : `Power supply detected as ${amps}A. USB devices are limited to 0.6A, so an external drive may disconnect. The official 27W supply gives 5A.`);
    if (p.undervoltNow != null) {
      line(p.undervoltNow ? 'down' : 'up', p.undervoltNow ? 'Voltage is too low right now' : 'Voltage is healthy');
      if (p.undervoltSeen && !p.undervoltNow) line('down', 'Voltage dropped too low at some point since the Pi started');
      if (p.throttledNow) line('down', 'The processor is being slowed down to protect itself');
    }
    if (!lines.length) lines.push(h('p', { class: 'hint' }, 'Power details are not available on this device.'));
    powerBox.replaceChildren(h('div', { class: 'list' }, lines));

    if (s.host) {
      const rows = [['Name', s.host.hostname], ['Model', s.host.model], ['System', s.host.os], ['Kernel', s.host.kernel], ['Running for', duration(s.uptime)], ['Homebase', `v${s.host.version}`]];
      hostBox.replaceChildren(...rows.flatMap(([k, v]) => [h('dt', null, k), h('dd', null, v || '–')]));
    }
    paintServices();
  }

  function paintServices() {
    const tiles = state.board.value.groups.flatMap((g) => g.tiles).filter((t) => t.check);
    servicesBox.replaceChildren(...(tiles.length ? tiles.map((t) => {
      const st = state.status[t.id];
      return h('div', { class: 'list-row' },
        h('span', { class: 'dot ' + (st ? (st.up ? 'up' : 'down') : '') }),
        h('span', null, t.name),
        h('span', { class: 'end' }, st ? (st.up ? `Online · ${st.ms} ms` : 'Not responding') : 'Checking…'));
    }) : [h('p', { class: 'hint' }, 'No apps have a status check yet. Add one from Apps → Edit.')]));
  }

  async function loadAudit() {
    try {
      const rows = await api('GET', 'audit');
      auditBox.replaceChildren(...rows.slice(0, 12).map((r) => h('div', { class: 'list-row' },
        h('span', { class: 'dot ' + (r.event.includes('failed') ? 'down' : 'up') }),
        h('span', null, r.event.charAt(0).toUpperCase() + r.event.slice(1)),
        h('span', { class: 'end' }, [r.ip, ago(r.ts)].filter(Boolean).join(' · ')))));
    } catch { /* shown on next visit */ }
  }

  const offs = [on('system', paint), on('status', paintServices)];
  const auditTimer = setInterval(loadAudit, 60000);
  paint();
  loadAudit();
  return () => { offs.forEach((off) => off()); clearInterval(auditTimer); };
}
