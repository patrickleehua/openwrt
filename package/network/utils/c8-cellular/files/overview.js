'use strict';
'require view';
'require c8cell.dashboard as C';
'require cellular.ui-kit as Kit';

const html = Kit.html, $ = Kit.$;
const POINTS = 61;
// Strength alone would call a strong but noisy signal excellent, so SINR has its say.
const word = ({rsrp, sinr}) => {
	const strong = rsrp >= -90 ? 3 : rsrp >= -100 ? 2 : rsrp >= -110 ? 1 : 0, clean = sinr == null ? strong : sinr >= 13 ? 3 : sinr >= 5 ? 2 : sinr >= 0 ? 1 : 0;
	return strong >= 2 && clean < 2 ? '信号强，但干扰大' : ['信号较弱','信号一般','信号良好','信号优秀'][Math.min(strong, clean)];
};
const states = {waiting:'正在读取信号', off:'模组已关闭', dialing:'正在拨号', searching:'正在搜网', unregistered:'还没有注册上网络', limited:'只有受限服务，可能欠费', denied:'网络拒绝了注册', stale:'等待信号更新'};
const speed = bytes => {
	const bits = bytes * 8;
	return bits >= 1e6 ? [(bits / 1e6).toFixed(bits >= 1e8 ? 0 : 1), 'Mbps'] : [(bits / 1e3).toFixed(bits >= 1e5 || !bits ? 0 : 1), 'kbps'];
};
const kbps = value => value == null ? '—' : String(+(value / 1000).toFixed(1));
const percent = (used, whole) => Number.isFinite(used) && whole > 0 ? Math.round(100 * used / whole) + '%' : null;
const registered = line => {
	const match = /^(NR|LTE)\s+\d+,(\d+)/.exec(line), text = ['未注册','已注册','正在搜索','被拒绝','未知','漫游中'];
	return match && text[match[2]] ? (match[1] === 'NR' ? '5G ' : '4G ') + text[match[2]] : line;
};

function rates(previous, current) {
	if (!previous || current.ifindex !== previous.ifindex || current.uptime < previous.uptime || current.rx < previous.rx || current.tx < previous.tx) return null;
	const elapsed = current.sampled - previous.sampled;
	return elapsed > 0 && elapsed <= 5 ? {rx:(current.rx - previous.rx) / elapsed, tx:(current.tx - previous.tx) / elapsed} : null;
}

return view.extend(Object.assign({
	load() {
		return Promise.all([C.status(), C.read('extrasStatus'), C.read('dashboardSystem'), C.read('optStatus'), C.pollInterval(), Kit.styles()]);
	},
	render([status, extra, system, opt, seconds]) {
		let signal = {state:'waiting'}, cpu = null;
		const history = [];
		const root = Kit.view(html`<section class="home-top"><div data-title aria-live="polite"></div><div class="meters" data-meters></div></section>
			<section class="panel flow-panel"><div class="rate"><dl><div><dt><i style="background:var(--cu-q5)"></i>下载</dt><dd data-down>—</dd></div><div><dt><i style="background:var(--cu-up)"></i>上传</dt><dd data-up>—</dd></div></dl><div data-draw></div></div><dl class="quota" data-quota></dl></section>
			<div class="cols3"><section data-link></section><section data-device></section><section data-lan></section></div>`);
		const plot = $('[data-draw]', root);

		/* ---------- headline and meters ---------- */
		const people = () => (system.leases || []).length;
		function headline() {
			const live = signal.state === 'registered' ? signal.signal : null, state = C.modemState(status);
			if (C.held(extra)) {
				const {title, note} = C.holdText(extra);
				return [title, note, C.raise];
			}
			const modem = html`<a class="btn" href="${C.url('cellular/advanced/modem')}">去看模组</a>`, sims = html`<a class="btn" href="${C.url('cellular/sim')}">去看 SIM 卡</a>`;
			if (state === 'off') return ['模组已关闭', '蜂窝网停用中，要在模组页打开。', modem];
			if (!live && state === 'scan') return ['模组正在扫描小区', '最长约 3 分钟，期间可能断网，扫完会自动恢复。'];
			if (!live && state === 'lost') return ['模组没有响应', '正在自动重试。' + (status.observed ? '信号暂时读不到，下面的连接信息是 ' + C.when(status.observed) + ' 的。' : ''), modem];
			const network = live ? [C.rat(live.technology), C.operator(live.operator), live.band ? (C.isNR(live.technology) ? 'n' : 'B') + live.band : ''].filter(Boolean).join(' · ') : '';
			const wired = extra.wan?.active && extra.wan.active !== 'cellular';
			if (status.up) return ['网络正常' + (people() ? '，' + people() + ' 台设备在用' : ''), [network, live ? word(live) : states[signal.state], wired ? '现在走有线' : '', status.uptime != null ? '已连接 ' + C.duration(status.uptime) : ''].filter(Boolean).join('，')];
			const sim = signal.state === 'sim' ? signal.sim : status.sim !== 'READY' ? status.sim : '';
			if (sim) return [sim === 'NOT INSERTED' ? '没有插 SIM 卡' : 'SIM 卡' + (C.simStates[sim] || '没有就绪'), wired ? '现在走有线上网。' : '解决后会自动拨号。', sims];
			return [wired ? '走有线上网，蜂窝没有连上' : status.pending || signal.state === 'dialing' ? '正在拨号' : '蜂窝没有连上网', [states[signal.state] || network, status.link_action].filter(Boolean).join('，'), modem];
		}
		function showSignal() {
			const [title, note, action] = headline(), live = signal.state === 'registered' ? signal.signal : {};
			Kit.paint($('[data-title]', root), html`<h1>${Kit.clauses(title)}</h1><p>${note}</p>${action ? html`<p style="margin-top:16px">${action}</p>` : ''}`);
			Kit.paint($('[data-meters]', root), [['RSRP','dBm',-125,-70],['RSRQ','dB',-20,-3],['SINR','dB',-10,30]].map(([name, unit, low, high]) => {
				const value = live[name.toLowerCase()];
				return html`<div class="meter"><span>${name}</span>${Kit.cells(value, low, high)}<output>${value == null ? '—' : html`${C.minus(value)} <small>${unit}</small>`}</output></div>`;
			}));
		}

		/* ---------- throughput ---------- */
		function draw(W) {
			const H = 160, mid = 114, x = i => i * (W - 2) / (POINTS - 1), points = history.map((p, i) => [i + POINTS - history.length, p]).filter(([, p]) => p);
			const base = html`<line x1="0" x2="${W}" y1="${mid + 1}" y2="${mid + 1}" stroke="var(--cu-hairline)"/>`;
			if (points.length < 2) return Kit.svg(W, H, html`${base}<text class="axis" x="${W / 2}" y="${mid - 28}" text-anchor="middle">${history.length > 6 ? '没有速率数据，恢复后继续画' : '正在收集速率'}</text>`, '还没有速率数据');
			const top = Math.max(125000, ...points.map(([, p]) => Math.max(p.rx, p.tx))) * 1.1, bits = top * 8, pow = 10 ** Math.floor(Math.log10(bits)), mark = [5, 2, 1].find(k => k * pow <= bits) * pow;
			// Runs are split at gaps, so an outage shows as missing data and not as zero.
			const runs = [];
			for (const entry of points) { const run = runs[runs.length - 1]; if (run && run[run.length - 1][0] === entry[0] - 1) run.push(entry); else runs.push([entry]); }
			const shape = (key, y0, dir, scale, color, opacity) => runs.filter(run => run.length > 1).map(run => {
				const line = run.map(([i, p], n) => (n ? 'L' : 'M') + x(i).toFixed(1) + ' ' + (y0 + dir * p[key] / top * scale).toFixed(1)).join('');
				return html`<path d="${line}L${x(run[run.length - 1][0]).toFixed(1)} ${y0}L${x(run[0][0]).toFixed(1)} ${y0}Z" fill="${color}" opacity="${opacity}"/><path d="${line}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round"/>`;
			});
			const level = mid - mark / 8 / top * 100, [n, unit] = speed(mark / 8);
			return Kit.svg(W, H, html`<line x1="0" x2="${W}" y1="${level}" y2="${level}" stroke="var(--cu-hairline)"/><text class="axis" x="${W}" y="${level - 5}" text-anchor="end">${Number(n)} ${unit}</text>
				${shape('rx', mid, -1, 100, 'var(--cu-q5)', .2)}${shape('tx', mid + 2, 1, 26, 'var(--cu-up)', .22)}${base}
				<text class="axis" x="0" y="${H - 1}">60 秒前</text><text class="axis" x="${W}" y="${H - 1}" text-anchor="end">现在</text>`, '最近一分钟的下载与上传速率');
		}
		function showRate(next) {
			history.push(next);
			if (history.length > POINTS) history.shift();
			for (const [part, key] of [['down','rx'],['up','tx']]) {
				const [n, unit] = next ? speed(next[key]) : ['—', ''];
				Kit.paint($('[data-' + part + ']', root), html`${n} <small>${unit}</small>`);
			}
			plot.redraw();
		}

		/* ---------- details ---------- */
		const amount = bytes => { const [n, unit] = C.size(bytes); return html`${n} <small>${unit}</small>`; };
		function show() {
			const usage = extra.usage || {}, known = !!usage.cycle_start, quota = (usage.quota_mib || 0) * 1048576, used = usage.used ?? (known ? usage.rx + usage.tx : null);
			const start = new Date((usage.cycle_start || '') + 'T00:00'), end = new Date((usage.cycle_end || '') + 'T00:00'), gone = (Date.now() - start) / 86400000, pace = gone >= 1 ? used / gone * (end - start) / 86400000 : null;
			Kit.paint($('[data-quota]', root), html`<div><dt><a href="${C.url('cellular/traffic/usage')}">今天的流量</a></dt><dd>${amount(usage.daily_used ?? (usage.today ? usage.today.rx + usage.today.tx : null))}</dd></div>
				<div><dt>本期${usage.days_left != null ? '，还剩 ' + usage.days_left + ' 天' : ''}</dt><dd>${amount(used)}${quota ? html` <small>/ ${C.bytes(quota)}</small>` : ''}</dd>
				${quota ? html`<div class="line"><i style="width:${Math.min(100, 100 * used / quota).toFixed(1)}%"></i></div>` : ''}<p>${usage.error || extra.error || (quota && used >= quota ? '已用完' : pace != null ? '照这样到期末约 ' + C.bytes(pace) : '')}</p></div>`);

			const serving = C.servingSignal(status), now = opt.status || {}, mode = opt.settings?.mode, switched = now.switches_today;
			const optimizer = !mode ? null : mode === 'off' ? '已关闭' : now.pause_until ? '暂停到 ' + C.when(now.pause_until) : (mode === 'auto' ? '自动' : '只建议') + (now.trial ? '，正在试用 ' + C.labelName(now.trial.target) : switched ? '，今天换过 ' + switched + ' 次' : '');
			const more = (key, rows) => html`<details class="more" data-keep="${key}"><summary data-keep="${key}-s">更多</summary>${Kit.facts(rows)}</details>`;
			const list = value => [].concat(value || []).filter(Boolean).join('，');
			Kit.paint($('[data-link]', root), html`<div class="sec-title"><h2>蜂窝连接</h2><a href="${C.url('cellular/locks')}">网络锁定</a></div>
				${Kit.facts([['小区', serving.pci != null ? C.cellName(serving.technology, serving.channel, serving.pci) : null], optimizer && ['智能优化', html`<a href="${C.url('cellular/optimizer')}">${optimizer}</a>`], ['IPv4', list(status.ipv4)], ['IPv6', list(status.ipv6)], ['APN', status.apn || '自动'],
					[status.qos?.kind || '5QI', status.qos?.value != null ? status.qos.value + (status.qos.source === 'nas' ? '，网络下发' : status.qos.defined ? '，配置值' : '') : null], ['AMBR 下/上', status.qos && (status.qos.dl_ambr_kbps != null || status.qos.ul_ambr_kbps != null) ? kbps(status.qos.dl_ambr_kbps) + ' / ' + kbps(status.qos.ul_ambr_kbps) + ' Mbps' : null], ['DNS', list(status.dns)]])}
				${more('link', [['数据接口', status.l3_device], ['PLMN', status.operator], ['网络注册', list((status.registration || []).map(registered))], ['载波', now.serving?.ca], ['连接后接收', C.bytes(status.traffic?.rx)], ['连接后发送', C.bytes(status.traffic?.tx)], status.errors?.length ? ['拨号错误', list(status.errors.map(e => e.code || e))] : null])}`);
			const memory = system.memory || {}, disk = system.storage || {}, sensors = (system.sensors || []).filter(row => Number.isFinite(row.value));
			const heat = sensors.find(row => /cpu/i.test(row.name)) || sensors[0];
			Kit.paint($('[data-device]', root), html`<div class="sec-title"><h2>设备</h2><a href="${C.url('cellular/sim')}">SIM 卡</a></div>
				${Kit.facts([['模组', [status.vendor, status.model].filter(Boolean).join(' ')], ['当前卡槽', [C.slots[status.active] || status.active, C.simStates[status.sim] || status.sim].filter(Boolean).join('，')], ['模组温度', status.temperature_c != null ? status.temperature_c + ' °C' : null],
					['CPU', [cpu == null ? '' : cpu + '%', heat ? Math.round(heat.value) + ' °C' : ''].filter(Boolean).join('，')], ['内存', percent(memory.MemTotal - memory.MemAvailable, memory.MemTotal)], ['存储', percent(disk.used, disk.total)], ['已运行', C.duration(system.uptime)]])}
				${more('device', [['基带版本', status.revision], ['拨号状态', status.link_action], ...(system.access_points || []).map(ap => ['无线 AP', (ap.ssid || '无线网络') + (ap.up ? '，运行中' : '，没有运行') + (ap.hidden ? '，隐藏' : '')]), ...sensors.filter(row => row !== heat).map(row => [row.name, Math.round(row.value) + ' °C'])])}`);
			Kit.paint($('[data-lan]', root), html`<div class="sec-title"><h2>局域网</h2><small class="muted">${list(system.lan)}</small></div>
				${people() ? Kit.facts(system.leases.map(row => [row.host || row.mac || '未命名设备', html`<span title="${row.mac || ''}">${row.address}</span>`])) : html`<p class="muted" style="margin-top:14px">还没有设备连上来</p>`}`);
			showSignal();
		}

		/* ---------- acquisition ---------- */
		const here = C.alive(root);
		let last = null, receivedAt = 0, stamp = null, timer = null, previous = null;
		// A held reading stays on screen while the modem is busy, but never longer than 15 seconds.
		async function readSignal() {
			timer = null;
			if (!here()) return;
			const begin = performance.now();
			if (!document.hidden) {
				const sample = await Promise.race([C.read('liveSignal'), new Promise(resolve => setTimeout(() => resolve({error:'timeout'}), 6000))]);
				if (!here()) return;
				const id = sample.sampled ?? sample.observed;
				if (sample.state === 'registered' && !sample.error && Number.isFinite(sample.signal?.rsrp)) {
					// A repeated cached reading must not extend its own lifetime.
					if (id !== stamp) { stamp = id; last = sample; receivedAt = performance.now(); }
				} else if (!sample.error && ['off','dialing','searching','unregistered','limited','denied','sim'].includes(sample.state)) {
					last = {state:sample.state, sim:sample.sim};
					receivedAt = performance.now();
				}
				if (last && performance.now() - receivedAt > 15000) last = {state:'stale'};
				if (last) { signal = last; showSignal(); }
			}
			timer = window.setTimeout(readSignal, Math.max(350, 1500 - (performance.now() - begin)));
		}
		C.every(1, root, async () => {
			const current = await C.read('linkCounters');
			const valid = !current.error && Number.isFinite(current.rx) && Number.isFinite(current.tx) && Number.isFinite(current.sampled);
			showRate(valid ? rates(previous, current) : null);
			previous = valid ? current : null;
		});
		C.every(seconds, root, async () => {
			const [a, b, c, d] = await Promise.all([C.status(), C.read('extrasStatus'), C.read('dashboardSystem'), C.read('optStatus')]);
			status = a.error ? {...status, stale:true} : a;
			if (!b.error) extra = b;
			if (!d.error) opt = d;
			if (!c.error) {
				const ticks = c.cpu_total - system.cpu_total, idle = c.cpu_idle - system.cpu_idle;
				cpu = ticks > 0 && idle >= 0 && idle <= ticks ? Math.round(100 * (ticks - idle) / ticks) : null;
				system = c;
			}
			show();
		});
		Kit.chart(plot, draw);
		show();
		timer = window.setTimeout(readSignal, 0);
		return root;
	}
}, C.nobuttons));
