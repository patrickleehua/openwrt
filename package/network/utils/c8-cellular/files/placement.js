'use strict';
'require view';
'require rpc';
'require fs';
'require c8cell.dashboard as C';
'require cellular.ui-kit as Kit';

const rpcStatus = rpc.declare({object:'c8.cellular', method:'placementStatus', reject:true, nobatch:true});
const rpcAction = rpc.declare({object:'c8.cellular', method:'placement',
	params:['action','label','turns','headings'], reject:true, nobatch:true});
// The supervisor rewrites this RAM file 2~3 times a second while the wizard runs.
const LIVE = '/var/run/c8-cellular/opt-live';
const SESSION = 600;
const LAP_SECONDS = 25;
const SECTORS = 24;
const verdicts = {first:['起点','neutral'], better:['更好','success'], same:['差不多','info'], worse:['更差','warning']};
// Receive chains in modem order; bearings are degrees clockwise from the CPE front (common public-mould designs).
const CHAINS = ['PRX','DRX','RX2','RX3'];
const LAYOUTS = {tower:['塔式',[0,90,180,270]], flat:['扁平盒式',[315,45,135,225]]};
const WINDS = ['北','东北','东','东南','南','西南','西','西北'];
const NS = 'http://www.w3.org/2000/svg';
const ARC = 'M50 8a42 42 0 1 1 0 84a42 42 0 1 1 0-84';
const STORE = 'c8p-antenna-layout';

async function act(action, extra = {}) {
	const value = await rpcAction(action, extra.label ?? '', extra.turns ?? 1, extra.headings ?? []);
	if (value?.error) throw new Error(value.error);
	return value;
}
function t(value) { return document.createTextNode(value == null || value === '' ? '—' : String(value)); }
function words(...parts) { return parts.filter(v => v != null && v !== '').join(' · '); }
function signed(value, digits = 1) {
	const n = Number(value);
	return Number.isFinite(n) ? (n >= 0 ? '+' : '−') + Math.abs(n).toFixed(digits) : '—';
}
function clockOf(seconds) {
	const s = Math.max(0, Math.round(seconds));
	return Math.floor(s / 60) + ':' + String(s % 60).padStart(2,'0');
}
function styles() {
	C.styles();
	if (!document.getElementById('c8o-styles'))
		document.head.appendChild(E('link',{id:'c8o-styles', rel:'stylesheet', href:L.resource('c8cell/optimizer.css')}));
}
function tone(score) {
	return score == null ? 'neutral' : score >= 70 ? 'success' : score >= 50 ? 'info' : score >= 30 ? 'warning' : 'danger';
}
function calm() { return !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches; }
function flash(node, cls) {
	if (calm()) return;
	node.classList.remove(cls);
	void node.offsetWidth;
	node.classList.add(cls);
}
function wrap(deg) { return ((deg % 360) + 360) % 360; }
function turn(deg) { return wrap(deg + 180) - 180; }
function wind(deg) { return WINDS[Math.round(wrap(deg) / 45) % 8]; }
function readStore() {
	try { return JSON.parse(window.localStorage.getItem(STORE)) || {}; } catch (error) { return {}; }
}
function writeStore(value) {
	try { window.localStorage.setItem(STORE, JSON.stringify(value)); } catch (error) {}
}
// −120 dBm danger → −100 warning → −80 and above success, mixed from the theme tokens.
function signalPaint(dbm) {
	const v = Math.max(-120, Math.min(-80, dbm));
	return v <= -100 ? 'color-mix(in srgb, var(--cell-warning) ' + Math.round((v + 120) * 5) + '%, var(--cell-danger))' :
		'color-mix(in srgb, var(--cell-success) ' + Math.round((v + 100) * 5) + '%, var(--cell-warning))';
}
function svg(tag, attrs, children) {
	const node = document.createElementNS(NS, tag);
	for (const [key, value] of Object.entries(attrs || {})) node.setAttribute(key, value);
	for (const child of children || []) node.appendChild(child);
	return node;
}
function polar(r, deg) {
	const a = (deg - 90) * Math.PI / 180;
	return [+(100 + r * Math.cos(a)).toFixed(2), +(100 + r * Math.sin(a)).toFixed(2)];
}
function arc(r, from, to) {
	const [x1, y1] = polar(r, from), [x2, y2] = polar(r, to);
	return 'M' + x1 + ' ' + y1 + 'A' + r + ' ' + r + ' 0 ' + (to - from > 180 ? 1 : 0) + ' 1 ' + x2 + ' ' + y2;
}
function wedge(r1, r2, from, to) {
	const [a, b] = polar(r2, from), [c, d] = polar(r2, to), [e, f] = polar(r1, to), [g, h] = polar(r1, from);
	return 'M' + a + ' ' + b + 'A' + r2 + ' ' + r2 + ' 0 0 1 ' + c + ' ' + d + 'L' + e + ' ' + f +
		'A' + r1 + ' ' + r1 + ' 0 0 0 ' + g + ' ' + h + 'Z';
}
function gauge(label) {
	const make = () => svg('path',{d:ARC, pathLength:100, transform:'rotate(-135 50 50)'});
	const track = make(), fill = make();
	track.setAttribute('class','c8o-gauge-track');
	fill.setAttribute('class','c8o-gauge-fill');
	const number = E('strong',{},'—');
	const node = E('div',{class:'c8o-gauge c8p-gauge', role:'meter', 'aria-label':label, 'aria-valuemin':0, 'aria-valuemax':100,
		'data-tone':'neutral'}, [svg('svg',{viewBox:'0 0 100 100', 'aria-hidden':'true', focusable:'false'},[track, fill]),
		E('div',{class:'c8o-gauge-label'},[number, E('span',{},'满分 100')])]);
	let shown = null, frame = 0;
	function count(from, to) {
		cancelAnimationFrame(frame);
		if (from == null || calm() || Math.abs(to - from) < .05) { number.textContent = to.toFixed(1); return; }
		const begin = performance.now();
		const step = now => {
			const k = Math.min(1, (now - begin) / 420), eased = 1 - Math.pow(1 - k, 3);
			number.textContent = (from + (to - from) * eased).toFixed(1);
			if (k < 1) frame = requestAnimationFrame(step);
		};
		frame = requestAnimationFrame(step);
	}
	return {node, set(value) {
		const v = value == null || !Number.isFinite(Number(value)) ? null : Math.max(0, Math.min(100, Number(value)));
		node.setAttribute('data-tone', tone(v));
		fill.style.strokeDashoffset = 75 - (v == null ? 0 : v * .75);
		if (v == null) {
			cancelAnimationFrame(frame);
			number.textContent = '—';
			node.removeAttribute('aria-valuenow');
		} else {
			count(shown == null ? 0 : shown, Number(value));
			node.setAttribute('aria-valuenow', v);
		}
		shown = v == null ? null : Number(value);
	}};
}
/* Sector dial: outer arcs = receive chains at their bearings (rotate with the CPE), inner ring = 24 heat sectors
 * holding an EWMA of the RSRP seen in each direction, centre = CPE glyph with its front marker. */
function sectorDial() {
	const rotor = (cls, children) => svg('g',{class:cls}, children);
	const sectors = [];
	for (let k = 0; k < SECTORS; k++)
		sectors.push(svg('path',{d:wedge(47, 72, k * 15 + .8, (k + 1) * 15 - .8), class:'c8p-sector'}));
	const best = rotor('c8p-best-sector', [svg('path',{d:wedge(44, 75, .4, 14.6)})]);
	const ants = CHAINS.map(() => {
		const path = svg('path',{d:arc(86, -34, 34), class:'c8p-ant-arc'});
		return {group:rotor('c8p-ant', [path]), path};
	});
	const glyph = rotor('c8p-cpe', [svg('rect',{x:87, y:84, width:26, height:34, rx:6}), svg('path',{d:'M93 79h14l-7-7z', class:'c8p-cpe-front'})]);
	const body = rotor('c8p-body', [...ants.map(a => a.group), glyph]);
	const target = rotor('c8p-target', [svg('path',{d:'M100 64V36', class:'c8p-target-line'}), svg('path',{d:'M93 38l7-12 7 12z'})]);
	const labels = svg('g',{class:'c8p-labels'});
	const ticks = [];
	for (let a = 0; a < 360; a += 30)
		ticks.push(svg('path',{d:'M' + polar(77, a).join(' ') + 'L' + polar(a % 90 ? 79 : 80.5, a).join(' ')}));
	const node = svg('svg',{viewBox:'0 0 200 200', class:'c8p-dial', role:'img', 'aria-label':'扇区信号分布'},[
		svg('circle',{cx:100, cy:100, r:74.5, class:'c8p-dial-face'}),
		svg('g',{class:'c8p-sectors'}, sectors), best, svg('g',{class:'c8p-ticks'}, ticks), labels, target, body]);
	const heat = new Array(SECTORS).fill(null);
	let shown = 0, strongest = -1;

	function spin(group, deg) { group.style.transform = 'rotate(' + deg + 'deg)'; }
	return {
		node,
		frame(kind) {
			const names = kind === 'world' ? [['北',0],['东',90],['南',180],['西',270]] : [[kind === 'relative' ? '起点' : '正面',0]];
			labels.replaceChildren(...names.map(([text, deg]) => {
				const [x, y] = polar(92, deg);
				return svg('text',{x, y, 'text-anchor':'middle', 'dominant-baseline':'central'},[document.createTextNode(text)]);
			}));
		},
		// Unwrap so 359° → 1° turns 2° instead of spinning back around.
		heading(deg) {
			shown += turn(deg - shown);
			spin(body, shown);
		},
		layout(bearings) { ants.forEach((a, i) => spin(a.group, bearings[i] ?? 0)); },
		antennas(values) {
			ants.forEach((a, i) => {
				const v = Number(values[i]);
				a.group.toggleAttribute('data-off', !Number.isFinite(v));
				if (!Number.isFinite(v)) return;
				a.path.setAttribute('data-tone', Kit.quality(v,{good:-85, fair:-100, poor:-110}));
				a.path.style.stroke = signalPaint(v);
				a.path.style.strokeWidth = (6 + 7 * (Math.max(-120, Math.min(-80, v)) + 120) / 40).toFixed(1);
			});
		},
		deposit(world, dbm) {
			const k = Math.floor(wrap(world) / 15) % SECTORS;
			const fresh = heat[k] == null;
			heat[k] = fresh ? dbm : heat[k] * .7 + dbm * .3;
			const path = sectors[k];
			path.setAttribute('data-seen','');
			path.style.fill = signalPaint(heat[k]);
			if (fresh) flash(path, 'is-new');
		},
		clear() {
			heat.fill(null);
			strongest = -1;
			for (const path of sectors) { path.removeAttribute('data-seen'); path.style.fill = ''; }
			best.removeAttribute('data-on');
		},
		empty() { return heat.every(v => v == null); },
		// Strongest visited sector; returns its centre bearing or null.
		strongest() {
			let k = -1;
			heat.forEach((v, i) => { if (v != null && (k < 0 || v > heat[k])) k = i; });
			if (k < 0) return null;
			if (k !== strongest) {
				strongest = k;
				best.setAttribute('data-on','');
				spin(best, k * 15);
				flash(best, 'is-glow');
			}
			return k * 15 + 7.5;
		},
		target(deg) {
			target.toggleAttribute('data-on', deg != null);
			if (deg != null) spin(target, deg);
		}
	};
}
// Smoothly collapsing region (grid-template-rows 0fr↔1fr); collapsed content is inert.
function collapsible(children, open) {
	const inner = E('div',{class:'c8p-collapse-inner'}, children);
	const node = E('div',{class:'c8p-collapse', 'data-open':open ? 'true' : 'false'}, inner);
	inner.inert = !open;
	return {node, set(value) {
		node.setAttribute('data-open', value ? 'true' : 'false');
		inner.inert = !value;
	}};
}
function segmented(name, options, value, onChange) {
	const inputs = options.map(([v, text]) => {
		const input = E('input',{type:'radio', name, value:v});
		input.checked = v === value;
		input.addEventListener('change', () => input.checked && onChange(v));
		return [input, E('label',{class:'c8p-seg-option'},[input, E('span',{},[text])])];
	});
	return {node:E('div',{class:'c8p-seg', role:'radiogroup', 'aria-label':'天线布局'}, inputs.map(([, l]) => l)),
		inputs:inputs.map(([i]) => i)};
}

return view.extend({
	handleSave: null,
	handleSaveApply: null,
	handleReset: null,
	load() {
		return rpcStatus().catch(error => ({error:error.message, spots:[]}));
	},
	render(initial) {
		styles();
		const writable = !!L.hasViewPermission();
		let active = !!initial.active, until = initial.session?.until || 0, started = initial.session?.started || 0;
		let baseline = null, lastScore = null, timer = null, useFile = true, list = [];
		let audio = null, beepTimer = null, headings = [], rotateStart = 0, rotating = !!initial.session?.rotate_start;
		let rotationResult = initial.session?.rotation || null, skipped = false, wake = null, heroVisible = true;
		let reopen = {start:false, rotate:false}, newest = null, sheetOpen = false;
		// Orientation: 'device' = CPE front up (no compass); 'world' = north up; 'relative' = phone heading without north.
		let frame = 'device', phoneHeading = null, frontAtCalibration = 0, rotateFrom = 0;
		const saved = readStore();
		let layout = {kind:LAYOUTS[saved.kind] || saved.kind === 'custom' ? saved.kind : 'tower',
			base:LAYOUTS[saved.base] ? saved.base : 'tower', offset:Number.isFinite(saved.offset) ? saved.offset : 0};

		/* ---------- live meter ---------- */
		const meter = gauge('实时信号分');
		const timerPill = E('span',{class:'c8p-timer', hidden:true});
		const delta = E('p',{class:'c8p-delta', 'data-tone':'neutral'},'—');
		const base = E('small',{class:'c8o-muted'});
		const detail = E('p',{class:'c8p-detail'});
		const status = E('p',{class:'c8p-status', 'aria-live':'polite'});
		const sessionBar = E('i',{style:'--value:0'});
		const sessionTrack = E('div',{class:'c8o-bar c8p-session', 'aria-hidden':'true', hidden:true}, sessionBar);
		const sound = E('input',{type:'checkbox'});

		/* ---------- progress ---------- */
		const progressFill = E('i');
		const progressNote = E('span',{class:'c8p-progress-note'});
		const progressSteps = [['1','开始'],['2','找最佳朝向和位置']].map(([n, text]) =>
			E('li',{'data-state':'pending'},[E('span',{class:'c8p-num', 'aria-hidden':'true'},[n]), E('span',{},[text])]));
		const progressTrack = E('div',{class:'c8p-progress-track', role:'progressbar', 'aria-label':'向导进度',
			'aria-valuemin':0, 'aria-valuemax':100}, progressFill);
		const progress = E('div',{class:'c8p-progress'},[E('ol',{},progressSteps), progressTrack, progressNote]);

		/* ---------- sector dial ---------- */
		const dial = sectorDial();
		const pointer = E('p',{class:'c8p-pointer', 'aria-live':'polite'},'—');
		const legend = E('ul',{class:'c8p-ant-legend', 'aria-label':'各天线信号'});
		const offset = E('input',{type:'range', min:-180, max:180, step:5, class:'c8p-offset'});
		offset.value = layout.offset;
		const offsetValue = E('output',{class:'c8o-num'});
		const offsetField = E('div',{class:'c8o-field c8p-offset-field'},[Kit.field('整体偏移', offset), offsetValue]);
		const layoutControl = segmented('c8p-layout', [['tower','塔式'],['flat','扁平盒式'],['custom','自定义偏移']], layout.kind, kind => {
			if (kind !== 'custom') layout.base = kind;
			layout.kind = kind;
			applyLayout();
		});
		const sensorReady = window.isSecureContext && typeof DeviceOrientationEvent !== 'undefined';
		const calibrationNote = E('small',{class:'c8o-muted'},[sensorReady ? '手机平放在 CPE 顶部，顶端朝 CPE 正面' : '需 HTTPS 才能读取指南针']);
		const clearDial = E('button',{type:'button', class:'btn cbi-button-neutral c8p-clear'},'清空');

		/* ---------- step 2 controls ---------- */
		const turns = E('select',{class:'cbi-input-select'},[E('option',{value:'1'},'1 圈'),
			E('option',{value:'2'},'2 圈（更可靠）'),E('option',{value:'3'},'3 圈（最可靠）')]);
		const rotation = E('p',{class:'c8p-rotation', 'aria-live':'polite', hidden:true});
		const rotateClock = E('p',{class:'c8p-rotate-clock', hidden:true});
		const rotateHeadline = E('strong',{});
		const rotateAdvice = E('small',{class:'c8o-muted'});
		const label = E('input',{type:'text', class:'cbi-input-text', maxlength:24, placeholder:'例如 窗边、书架顶上'});
		const confirmBox = E('div',{class:'c8p-confirm', role:'status', 'aria-live':'polite', hidden:true});
		label.disabled = turns.disabled = !writable;

		/* ---------- records panel ---------- */
		const recordsId = 'c8p-records';
		const countBadge = E('span',{class:'c8p-count'},'0');
		const dockCount = E('span',{class:'c8p-count'},'0');
		const bestLine = E('p',{class:'c8p-best'});
		const spots = E('div',{class:'c8p-spots'});
		const dockMeter = E('span',{class:'c8p-dock-meter', hidden:true});

		function bearings() {
			const kind = layout.kind === 'custom' ? layout.base : layout.kind;
			const shift = layout.kind === 'custom' ? layout.offset : 0;
			return LAYOUTS[kind][1].map(b => wrap(b + shift));
		}
		function applyLayout() {
			offsetField.hidden = layout.kind !== 'custom';
			offsetValue.textContent = (layout.offset > 0 ? '+' : '') + layout.offset + '°';
			dial.layout(bearings());
			writeStore(layout);
		}
		offset.addEventListener('input', () => {
			layout.offset = Number(offset.value) || 0;
			applyLayout();
		});
		// CPE front bearing in the dial frame.
		function cpeHeading() {
			if (frame === 'world') return phoneHeading ?? frontAtCalibration;
			if (frame === 'relative') return turn((phoneHeading ?? frontAtCalibration) - frontAtCalibration);
			if (rotating) return rotateFrom + (performance.now() - rotateStart) / 1000 * 360 / LAP_SECONDS;
			return 0;
		}
		function pickChains(ant) {
			if (!ant) return [];
			const key = Object.keys(ant).find(k => /^NR/.test(k) && ant[k]?.length) || Object.keys(ant).find(k => ant[k]?.length);
			return key ? ant[key].slice(0, 4).map(Number) : [];
		}
		function showDial(values) {
			const heading = cpeHeading();
			dial.heading(heading);
			if (values.length) {
				dial.antennas(values);
				const set = bearings();
				values.forEach((v, i) => { if (Number.isFinite(v)) dial.deposit(heading + set[i], v); });
				legend.replaceChildren(...values.map((v, i) => E('li',{},[
					E('i',{style:Number.isFinite(v) ? 'background:' + signalPaint(v) : ''}),
					E('span',{},[CHAINS[i]]), E('strong',{class:'c8o-num'},[Number.isFinite(v) ? String(v) : '—'])])));
			}
			const target = dial.strongest();
			clearDial.disabled = dial.empty();
			if (target == null) { pointer.textContent = active ? '转动 CPE，轮盘会记下各方向的信号' : '开始向导后显示'; return; }
			const diff = Math.round(turn(target - heading) / 10) * 10;
			const text = Math.abs(diff) <= 10 ? '已朝向最强方向' : frame === 'world' ?
				'向' + wind(target) + '（约 ' + Math.round(wrap(target) / 10) * 10 + '°）转' :
				(diff > 0 ? '向右转约 ' : '向左转约 ') + Math.abs(diff) + '°';
			if (pointer.textContent !== text) pointer.textContent = text;
		}
		clearDial.addEventListener('click', () => { dial.clear(); showDial([]); });

		function showDock() {
			const left = Math.round(until - Date.now() / 1000);
			dockMeter.textContent = words((lastScore == null ? '—' : Number(lastScore).toFixed(1)) + ' 分',
				baseline != null && lastScore != null ? signed(lastScore - baseline) : null,
				active && left > 0 ? clockOf(left) : null);
			dockMeter.hidden = !active || heroVisible;
			dockMeter.setAttribute('data-tone', tone(lastScore));
			dock.hidden = !active && !list.length;
		}
		function showLive(live) {
			if (!live || live.score == null) {
				meter.set(null);
				lastScore = null;
				delta.textContent = active ? '等待采样' : '未开始';
				delta.setAttribute('data-tone','neutral');
				base.textContent = '';
				detail.textContent = '';
				showDial([]);
				showDock();
				return;
			}
			const previous = lastScore;
			lastScore = Number(live.score);
			if (baseline == null) baseline = lastScore;
			meter.set(lastScore);
			if (previous != null && lastScore - previous >= 2) flash(meter.node, 'is-up');
			const d = lastScore - baseline;
			delta.textContent = '比起点 ' + signed(d) + ' 分';
			delta.setAttribute('data-tone', d >= 3 ? 'success' : d <= -3 ? 'warning' : 'neutral');
			base.textContent = '起点 ' + baseline.toFixed(1) + ' 分';
			detail.textContent = words(live.tech, live.sinr != null ? 'SINR ' + live.sinr + ' dB' : null,
				live.rsrp != null ? 'RSRP ' + live.rsrp + ' dBm' : null);
			showDial(pickChains(live.ant));
			showDock();
		}
		function bestOf(rows) {
			return rows.length ? rows.reduce((a, b) => (Number(b.score) > Number(a.score) ? b : a)) : null;
		}
		function showSpots(rows) {
			list = rows || [];
			const best = list.length > 1 ? bestOf(list) : null;
			countBadge.textContent = dockCount.textContent = String(list.length);
			bestLine.textContent = best ? '最佳：' + best.label + ' · ' + best.score + ' 分' : '';
			spots.replaceChildren(!list.length ? E('div',{class:'c8o-empty'},[E('strong',{},'还没有记录位置')]) :
				E('div',{class:'c8o-scroll'},E('table',{class:'c8o-table c8p-table'},[
					E('thead',{},E('tr',{},['位置','分数','结论','下载'].map(h => E('th',{scope:'col'},[h])))),
					E('tbody',{},list.map(s => {
						const [text, color] = verdicts[s.verdict] || [s.verdict, 'neutral'];
						const cls = [s === best ? 'is-best' : '', s.label === newest && s === list[list.length - 1] ? 'is-new' : ''].join(' ').trim();
						return E('tr',{class:cls},[
							E('td',{},[t(s.label)]),
							E('td',{},[E('strong',{class:'c8p-score'},[t(s.score)]),
								E('small',{class:'c8o-muted'},[words(s.rsrp != null ? 'RSRP ' + s.rsrp : null,
									s.sinr != null ? 'SINR ' + s.sinr : null, s.sigma != null ? '±' + s.sigma : null)])]),
							E('td',{},[E('div',{class:'c8p-badges'},[Kit.badge(text, color),
								s.delta != null && s.verdict !== 'first' ? E('span',{class:'c8o-num'},[signed(s.delta)]) : '',
								s === best ? Kit.badge('最佳','success') : ''])]),
							E('td',{class:'c8o-num'},[t(s.mbps != null ? s.mbps + ' Mbps' : null)])]);
					}))
				])));
			newest = null;
			flow();
		}
		function showRotation(result) {
			rotationResult = result;
			const deg = Number(result?.best_deg);
			const ok = result && result.ok && result.significant && Number.isFinite(deg);
			// best_deg is measured from the heading at rotation start, in the turning direction.
			dial.target(ok ? rotateFrom + deg : null);
			rotateHeadline.textContent = !result ? '' : !result.ok ? '旋转没有得到结果' :
				ok ? '建议朝向：约 ' + Math.round(deg) + '°' : '朝向影响不大';
			rotateAdvice.textContent = result ? words(result.advice,
				result.amplitude_db != null ? '强弱差 ' + result.amplitude_db + ' dB' : null) : '';
		}

		/* ---------- flow state ---------- */
		const startToggle = E('button',{type:'button', class:'c8p-step-toggle', 'aria-expanded':'true'},[
			E('strong',{},'开始'), E('span',{class:'c8p-step-summary'})]);
		const flowToggle = E('div',{class:'c8p-step-title'},[E('strong',{},'找最佳朝向和位置'), E('span',{class:'c8p-step-summary'})]);
		const rotateToggle = E('button',{type:'button', class:'c8p-part-summary', 'aria-expanded':'false', hidden:true},[
			E('span',{class:'c8p-part-check', 'aria-hidden':'true'}),
			E('span',{class:'c8p-part-summary-text'},[rotateHeadline, rotateAdvice]),
			E('span',{class:'c8p-reopen'},'重新旋转')]);

		function phase() {
			if (!active) return 'idle';
			return rotationResult?.ok || skipped || list.length ? 'spots' : 'rotate';
		}
		function flow() {
			const p = phase();
			const startOpen = p === 'idle' || reopen.start;
			stepStart.setAttribute('data-state', p === 'idle' ? 'current' : 'done');
			startCollapse.set(startOpen);
			startToggle.disabled = p === 'idle';
			startToggle.setAttribute('aria-expanded', startOpen ? 'true' : 'false');
			startToggle.lastChild.textContent = p === 'idle' ? '' : '已开始' + (timerPill.textContent ? ' · ' + timerPill.textContent : '');

			stepFlow.setAttribute('data-state', p === 'idle' ? 'pending' : 'current');
			flowCollapse.set(p !== 'idle');
			flowToggle.lastChild.textContent = p === 'idle' ? '开始向导后解锁' : '';

			const rotateDone = p === 'spots' && !rotating;
			const rotateOpen = p === 'rotate' || rotating || (rotateDone && reopen.rotate);
			partA.setAttribute('data-state', rotateDone ? 'done' : p === 'idle' ? 'pending' : 'current');
			rotateCollapse.set(rotateOpen);
			rotateToggle.hidden = !rotateDone;
			rotateToggle.setAttribute('aria-expanded', rotateOpen ? 'true' : 'false');
			if (rotateDone && !rotationResult?.ok) {
				rotateHeadline.textContent = skipped ? '已跳过旋转' : '没有旋转结果';
				rotateAdvice.textContent = '';
			}
			partB.setAttribute('data-state', p === 'spots' ? 'current' : 'pending');
			spotsCollapse.set(p === 'spots');

			const value = p === 'idle' ? 0 : p === 'rotate' ? 40 : list.length >= 2 ? 100 : 70;
			progressFill.style.setProperty('--value', value);
			progressTrack.setAttribute('aria-valuenow', value);
			progressSteps[0].setAttribute('data-state', p === 'idle' ? 'current' : 'done');
			progressSteps[1].setAttribute('data-state', p === 'idle' ? 'pending' : list.length >= 2 ? 'done' : 'current');
			const note = p === 'idle' ? '第 1 步：开始向导' : p === 'rotate' ? '第 2 步：旋转找朝向（可跳过）' :
				list.length >= 2 ? '已比较 ' + list.length + ' 个位置' : '第 2 步：换位置并记录';
			progressNote.textContent = note;
			progressTrack.setAttribute('aria-valuetext', note);
			showDock();
		}

		async function readLive() {
			if (useFile) {
				try { return JSON.parse(await fs.read(LIVE)); }
				catch (error) { useFile = false; }
			}
			return (await rpcStatus()).live || {};
		}
		async function tick() {
			timer = null;
			if (!active) return;
			const now = Date.now() / 1000, left = Math.round(until - now);
			if (until && left <= 0) {
				setActive(false);
				status.textContent = '向导已到时结束，可以重新开始。';
				return;
			}
			if (until) {
				timerPill.textContent = '剩余 ' + clockOf(left);
				const total = started && until > started ? until - started : SESSION;
				sessionBar.style.setProperty('--value', Math.max(0, Math.min(100, 100 * left / total)));
				if (phase() !== 'idle') startToggle.lastChild.textContent = '已开始 · ' + timerPill.textContent;
			}
			if (rotating) {
				const elapsed = (performance.now() - rotateStart) / 1000, expected = Number(turns.value) * LAP_SECONDS;
				rotateClock.textContent = '已转 ' + clockOf(elapsed) + ' / 约 ' + clockOf(expected) +
					(headings.length ? ' · ' + headings.length + ' 个方向' : '');
			}
			if (!document.hidden) {
				try {
					showLive(await readLive());
					if (status.dataset.error) { status.textContent = ''; delete status.dataset.error; }
				}
				catch (error) { status.textContent = '读取信号失败：' + error.message; status.dataset.error = '1'; }
			}
			timer = window.setTimeout(tick, 700);
		}
		function beep() {
			if (!audio || lastScore == null) return;
			const osc = audio.createOscillator(), gain = audio.createGain();
			osc.frequency.value = 500 + lastScore * 6;
			gain.gain.value = 0.12;
			osc.connect(gain).connect(audio.destination);
			osc.start();
			osc.stop(audio.currentTime + 0.04);
		}
		function beepLoop() {
			beepTimer = null;
			if (!sound.checked || !active) return;
			beep();
			// Faster ticks for a better signal, like a Geiger counter.
			beepTimer = window.setTimeout(beepLoop, Math.max(120, 1100 - (lastScore ?? 0) * 10));
		}
		sound.addEventListener('change', () => {
			if (!sound.checked) return;
			const Context = window.AudioContext || window.webkitAudioContext;
			if (Context) {
				audio = audio || new Context();
				audio.resume?.();
			}
			if (!beepTimer) beepLoop();
		});
		function onOrientation(event) {
			if (event.alpha != null && headings.length < 3000)
				headings.push([Math.round(performance.now() - rotateStart), Math.round(event.alpha * 10) / 10]);
		}
		async function sensorPermission() {
			if (typeof DeviceOrientationEvent === 'undefined') return false;
			if (typeof DeviceOrientationEvent.requestPermission === 'function') {
				try { return await DeviceOrientationEvent.requestPermission() === 'granted'; }
				catch (error) { return false; }
			}
			return true;
		}
		// Compass heading: iOS webkitCompassHeading, else absolute alpha (counter-clockwise) → clockwise degrees.
		function onHeading(event) {
			let value = null, absolute = false;
			if (Number.isFinite(event.webkitCompassHeading)) { value = event.webkitCompassHeading; absolute = true; }
			else if (event.alpha != null) { value = (360 - event.alpha) % 360; absolute = event.absolute || event.type === 'deviceorientationabsolute'; }
			if (value == null) return;
			phoneHeading = value;
			if (absolute && frame === 'relative') frame = 'world';
			onHeading.absolute = onHeading.absolute || absolute;
		}
		const headingEvent = 'ondeviceorientationabsolute' in window ? 'deviceorientationabsolute' : 'deviceorientation';
		async function keepAwake(on) {
			try {
				if (on && !wake && navigator.wakeLock && !document.hidden) wake = await navigator.wakeLock.request('screen');
				if (!on && wake) { await wake.release(); wake = null; }
			} catch (error) { wake = null; }
		}
		document.addEventListener('visibilitychange', () => {
			if (!document.hidden && active) { wake = null; keepAwake(true); }
		});
		function stopRotation() {
			window.removeEventListener('deviceorientation', onOrientation);
			rotating = false;
			rotation.hidden = rotateClock.hidden = true;
			dialWrap.removeAttribute('data-scanning');
		}

		const calibrate = Kit.action('用手机校准方向', async () => {
			if (!await sensorPermission()) throw new Error('没有获得手机方向权限');
			window.removeEventListener(headingEvent, onHeading);
			phoneHeading = null;
			onHeading.absolute = false;
			window.addEventListener(headingEvent, onHeading);
			for (let i = 0; i < 30 && phoneHeading == null; i++) await new Promise(r => window.setTimeout(r, 100));
			if (phoneHeading == null) {
				window.removeEventListener(headingEvent, onHeading);
				throw new Error('没有读到手机方向，请确认用 HTTPS 访问并允许传感器');
			}
			frontAtCalibration = phoneHeading;
			frame = onHeading.absolute ? 'world' : 'relative';
			dial.frame(frame);
			dial.clear();
			calibrationNote.textContent = frame === 'world' ? '已校准 · 正面朝' + wind(frontAtCalibration) + '（' + Math.round(frontAtCalibration) + '°）' :
				'已校准 · 相对方向（手机没有提供正北）';
			showDial([]);
		},{disabled:!sensorReady, busyLabel:'读取方向…'});

		const start = Kit.action('开始向导', async () => {
			const state = await act('start');
			baseline = null;
			skipped = false;
			reopen = {start:false, rotate:false};
			dial.clear();
			showRotation(null);
			apply(state);
		},{disabled:!writable, kind:'apply', busyLabel:'正在启动…'});
		const stop = Kit.action('结束向导', async () => {
			apply(await act('stop'));
			status.textContent = '已结束，位置记录会保留。';
		},{disabled:() => !writable || !active});
		const rotateOn = Kit.action('开始旋转', async () => {
			const usable = await sensorPermission();
			headings = [];
			if (usable) window.addEventListener('deviceorientation', onOrientation);
			await act('rotate_start');
			rotateFrom = frame === 'device' ? 0 : cpeHeading();
			rotateStart = performance.now();
			rotating = true;
			showRotation(null);
			dialWrap.setAttribute('data-scanning','');
			rotateClock.hidden = rotation.hidden = false;
			rotateClock.textContent = '已转 0:00 / 约 ' + clockOf(Number(turns.value) * LAP_SECONDS);
			rotation.textContent = '连同手机慢慢原地转 ' + turns.value + ' 圈，转完点“结束旋转”';
			refresh();
			flow();
		},{disabled:() => !writable || !active || rotating, kind:'apply', busyLabel:'准备中…'});
		const rotateOff = Kit.action('结束旋转', async () => {
			stopRotation();
			refresh();
			const result = (await act('rotate_stop',{turns:Number(turns.value), headings})).rotation || {ok:false};
			reopen.rotate = false;
			showRotation(result);
			flow();
			if (result.ok) window.setTimeout(() => label.focus({preventScroll:true}), 350);
		},{disabled:() => !writable || !active || !rotating, busyLabel:'计算中…'});
		const skip = Kit.action('跳过旋转', async () => {
			skipped = true;
			reopen.rotate = false;
			flow();
			window.setTimeout(() => label.focus({preventScroll:true}), 350);
		},{disabled:() => !writable || !active || rotating});
		const record = Kit.action('记录当前位置', async () => {
			const name = label.value.trim();
			const before = bestOf(list);
			const state = await act('spot',{label:name});
			label.value = '';
			const spotsNow = state.spots || [];
			const added = spotsNow[spotsNow.length - 1] || state.comparison || {};
			newest = added.label;
			showSpots(spotsNow);
			const c = state.comparison || added;
			const score = Number(added.score), bestScore = Number(before?.score);
			const who = '已记录「' + (added.label || name || '当前位置') + '」';
			const headline = !before || !Number.isFinite(score) ? who + '作为起点' + (Number.isFinite(score) ? '：' + score.toFixed(1) + ' 分' : '') :
				score > bestScore ? who + '：比最佳高 ' + (score - bestScore).toFixed(1) + ' 分' :
				score < bestScore ? who + '：比最佳「' + before.label + '」低 ' + (bestScore - score).toFixed(1) + ' 分' : who + '：与最佳持平';
			confirmBox.hidden = false;
			confirmBox.setAttribute('data-tone', (verdicts[c.verdict] || [, 'neutral'])[1]);
			confirmBox.replaceChildren(E('strong',{},[headline]), c.advice ? E('small',{},[c.advice]) : '');
			flash(confirmBox, 'is-in');
			flash(dockCount, 'is-bump');
		},{disabled:() => !writable || !active, kind:'apply', busyLabel:'记录中…'});
		const speed = Kit.action('测速当前位置', async () => {
			const state = await act('speedtest');
			showSpots(state.spots);
			confirmBox.hidden = false;
			confirmBox.setAttribute('data-tone','info');
			confirmBox.replaceChildren(E('strong',{},[state.mbps != null ? '当前位置下载 ' + state.mbps + ' Mbps' : '测速完成']));
			flash(confirmBox, 'is-in');
		},{disabled:() => !writable || !active, busyLabel:'测速中…'});
		const rules = [[stop, () => !writable || !active], [rotateOn, () => !writable || !active || rotating],
			[rotateOff, () => !writable || !active || !rotating], [skip, () => !writable || !active || rotating],
			[record, () => !writable || !active], [speed, () => !writable || !active]];
		function refresh() {
			for (const [button, rule] of rules) if (button.getAttribute('aria-busy') !== 'true') button.disabled = rule();
			sound.disabled = !active;
		}
		function setActive(value) {
			active = value;
			timerPill.hidden = sessionTrack.hidden = !active || !until;
			if (!active) {
				timerPill.textContent = '';
				if (rotating) stopRotation();
				showLive(null);
			}
			refresh();
			if (!active && !status.dataset.error && !writable) status.textContent = '当前账号只读，不能启动向导。';
			if (active && !status.dataset.error) status.textContent = '';
			if (active && !timer) tick();
			if (active && sound.checked && !beepTimer) beepLoop();
			keepAwake(active);
			hero.toggleAttribute('data-idle', !active);
			flow();
		}
		function apply(state) {
			until = state.session?.until || 0;
			started = state.session?.started || 0;
			showSpots(state.spots);
			showLive(state.live);
			setActive(!!state.active);
		}

		/* ---------- layout ---------- */
		const hero = E('section',{class:'c8o-card c8p-live'},[
			E('div',{class:'c8p-live-head'},[E('span',{class:'c8o-eyebrow'},'实时信号分'), timerPill]),
			sessionTrack,
			meter.node,
			E('div',{class:'c8p-delta-row'},[delta, base]),
			detail,
			status,
			E('div',{class:'c8o-field c8p-sound'},[Kit.field('提示音（信号越好越密）', sound)])
		]);

		const startCollapse = collapsible([
			E('div',{class:'c8p-step-body'},[
				E('p',{class:'c8o-muted'},'带上手机站到 CPE 旁边，最长 10 分钟。'),
				E('div',{class:'c8o-actions'},[start])
			])], true);
		const stepStart = E('section',{class:'c8p-step', 'data-state':'current'},[
			E('div',{class:'c8p-step-head'},[E('span',{class:'c8p-num', 'aria-hidden':'true'},'1'), startToggle, stop]),
			startCollapse.node]);
		startToggle.addEventListener('click', () => { reopen.start = !reopen.start; flow(); });
		rotateToggle.addEventListener('click', () => { reopen.rotate = !reopen.rotate; flow(); });

		const dialWrap = E('div',{class:'c8p-dial-wrap'},[dial.node]);
		const radar = E('div',{class:'c8p-radar'},[
			pointer,
			dialWrap,
			E('div',{class:'c8p-radar-side'},[
				legend,
				E('div',{class:'c8p-layout'},[E('span',{class:'c8p-layout-label'},'天线布局'), layoutControl.node, offsetField,
					E('small',{class:'c8o-muted'},'天线方位为公模近似，只需大致方向')]),
				E('div',{class:'c8p-calibrate'},[E('div',{class:'c8o-actions'},[calibrate, clearDial]), calibrationNote])
			])]);
		const rotateCollapse = collapsible([
			E('div',{class:'c8p-rotate-body'},[
				E('div',{class:'c8o-field c8p-turns'},[Kit.field('转动圈数', turns)]),
				E('div',{class:'c8o-actions'},[rotateOn, rotateOff, skip]),
				rotateClock, rotation])], false);
		const partA = E('div',{class:'c8p-part', 'data-state':'pending'},[
			E('div',{class:'c8p-part-head'},[E('span',{class:'c8p-part-key'},'A'), E('strong',{},'旋转找朝向'),
				E('span',{class:'c8p-chip'},'可跳过')]),
			rotateToggle, rotateCollapse.node]);
		const spotsCollapse = collapsible([
			E('div',{class:'c8p-record'},[E('div',{class:'c8o-field'},[Kit.field('位置名称', label)]), record, speed]),
			confirmBox], false);
		const partB = E('div',{class:'c8p-part', 'data-state':'pending'},[
			E('div',{class:'c8p-part-head'},[E('span',{class:'c8p-part-key'},'B'), E('strong',{},'比较位置'),
				E('small',{class:'c8o-muted'},'每换一处静置 10 秒再记录')]),
			spotsCollapse.node]);
		const flowCollapse = collapsible([E('div',{class:'c8p-step-body c8p-parts'},[radar, partA, partB])], false);
		const stepFlow = E('section',{class:'c8p-step', 'data-state':'pending'},[
			E('div',{class:'c8p-step-head'},[E('span',{class:'c8p-num', 'aria-hidden':'true'},'2'), flowToggle]),
			flowCollapse.node]);

		const closeSheet = E('button',{type:'button', class:'btn cbi-button-neutral c8p-sheet-close'},'收起');
		const records = E('section',{class:'c8o-card c8p-records', id:recordsId, 'data-open':'false',
			'aria-labelledby':'c8p-records-title'},[
			E('div',{class:'c8o-card-head'},[E('h3',{id:'c8p-records-title'},['位置记录', countBadge]), closeSheet]),
			bestLine, spots]);
		const dockButton = E('button',{type:'button', class:'c8p-dock-button', 'aria-controls':recordsId, 'aria-expanded':'false'},
			['位置记录', dockCount]);
		const dock = E('div',{class:'c8p-dock', hidden:true},[dockMeter, dockButton]);
		const backdrop = E('div',{class:'c8p-backdrop', 'aria-hidden':'true'});
		function sheet(open) {
			sheetOpen = open;
			records.setAttribute('data-open', open ? 'true' : 'false');
			backdrop.setAttribute('data-open', open ? 'true' : 'false');
			dockButton.setAttribute('aria-expanded', open ? 'true' : 'false');
			if (open) window.setTimeout(() => closeSheet.focus({preventScroll:true}), 50);
			else if (records.contains(document.activeElement)) dockButton.focus({preventScroll:true});
		}
		dockButton.addEventListener('click', () => sheet(!sheetOpen));
		closeSheet.addEventListener('click', () => sheet(false));
		backdrop.addEventListener('click', () => sheet(false));
		records.addEventListener('keydown', event => { if (event.key === 'Escape' && sheetOpen) { event.stopPropagation(); sheet(false); } });

		const page = E('div',{class:'c8-panel c8o-page c8p-page'},[
			E('div',{class:'c8o-pagehead'},[E('h2',{},'摆放向导')]),
			progress,
			E('div',{class:'c8p-grid'},[
				E('div',{class:'c8p-col-live'},[hero]),
				E('div',{class:'c8p-col-steps'},[E('div',{class:'c8p-flow'},[stepStart, stepFlow]), records])
			]),
			backdrop, dock
		]);

		dial.frame(frame);
		applyLayout();
		apply(initial);
		showRotation(rotationResult);
		flow();
		if (initial.error) { status.textContent = '读取向导状态失败：' + initial.error; status.dataset.error = '1'; }
		if (typeof IntersectionObserver === 'function')
			new IntersectionObserver(entries => { heroVisible = entries.some(e => e.isIntersecting); showDock(); })
				.observe(meter.node);

		return Kit.panel(page);
	}
});
