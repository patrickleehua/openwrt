'use strict';
'require view';
'require fs';
'require c8cell.dashboard as C';
'require cellular.ui-kit as Kit';

const html = Kit.html, $ = Kit.$, $$ = Kit.$$, clamp = Kit.clamp;
// The supervisor rewrites this RAM file 2~3 times a second while the wizard runs.
const LIVE = '/var/run/c8-cellular/opt-live';
const SESSION = 600, LAP = 25, HOLD = 10, NEAR = 2, STORE = 'c8p-antenna-layout', DRAFT = 'c8p-session';
const names = ['窗边','阳台','柜顶','书架顶上','电视柜','卧室窗边','门口'];
const hours = ['十二','一','两','三','四','五','六','七','八','九','十','十一'];
// Receive chains in modem order; where each one points relative to the front, by common enclosure designs.
const chains = ['PRX','DRX','RX2','RX3'];
const layouts = {tower:['塔式', ['前','右','后','左']], flat:['扁平盒式', ['左前','右前','右后','左后']], unknown:['不确定', []]};
const TAU = Math.PI / 180, CX = 186, CY = 192;
const point = (r, deg) => [CX + r * Math.sin(deg * TAU), CY - r * Math.cos(deg * TAU)];
const P = (r, deg) => point(r, deg).map(v => v.toFixed(2)).join(' ');
const wedge = (r1, r2, a, b) => `M${P(r2, a)}A${r2} ${r2} 0 0 1 ${P(r2, b)}L${P(r1, b)}A${r1} ${r1} 0 0 0 ${P(r1, a)}Z`;
const wrap = deg => ((deg % 360) + 360) % 360, turned = deg => wrap(deg + 180) - 180;
const clock = seconds => { const s = Math.max(0, Math.round(seconds)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
const mean = list => list.length ? list.reduce((a, b) => a + b, 0) / list.length : null;
const top = list => list.reduce((a, b) => !a || b.score > a.score ? b : a, null);
const sleep = ms => new Promise(resolve => window.setTimeout(resolve, ms));
function memory(value) {
	try {
		if (value) window.localStorage.setItem(STORE, JSON.stringify(value));
		return JSON.parse(window.localStorage.getItem(STORE)) || {};
	} catch (error) { return {}; }
}

// The router forgets its session when the C8 loses power, and logging in again reloads this page. So the spots
// measured so far also stay in this browser tab until the wizard ends.
function draft(value) {
	try {
		if (value) window.sessionStorage.setItem(DRAFT, JSON.stringify(value));
		else if (value === null) window.sessionStorage.removeItem(DRAFT);
		const kept = JSON.parse(window.sessionStorage.getItem(DRAFT));
		return kept && Date.now() < kept.until && Array.isArray(kept.spots) ? kept : null;
	} catch (error) { return null; }
}

return view.extend(Object.assign({
	load() { return Promise.all([C.read('placementStatus'), C.read('status'), Kit.styles()]); },
	render([initial, status]) {
		const root = Kit.view(html`<div data-stage></div>`), stage = $('[data-stage]', root);
		// The page keeps its own list: the router forgets every spot when the C8 is unplugged and carried around.
		let spots = (initial.spots || []).slice(), here = null, settled = null, step = '', token = 0;
		let live = null, level = null, stamp = null, fresh = 0, misses = 0, deadline = 0, running = false;
		let laps = null, goal = null, compass = null, sound = false, audio = null, wake = null, paused = '';
		const saved = memory();
		let layout = layouts[saved.kind] ? saved.kind : saved.kind === 'custom' ? 'unknown' : 'tower';
		const left = () => (deadline - performance.now()) / 1000;
		const best = () => top(spots), rival = () => top(spots.filter(row => row !== here));
		const alive = C.alive(root);

		/* ---------- session and samples ---------- */
		const keep = () => draft({spots, until:Date.now() + 1000 * SESSION});
		function adopt(state) {
			const session = state.session || {};
			// Router and browser clocks can differ; the newest sample carries the router's own time.
			const now = state.live?.t || (session.started && Date.now() / 1000 - session.started > SESSION ? session.started : Date.now() / 1000);
			deadline = performance.now() + 1000 * clamp((session.until || now + SESSION) - now, 0, SESSION);
			running = !!state.active;
		}
		async function begin() {
			const state = await C.call('placement', 'start', '', 1, []);
			deadline = performance.now() + 1000 * SESSION;
			running = true;
			live = level = stamp = null;
			fresh = performance.now();
			misses = 0;
			if (spots.length) keep();
			awake(true);
			if (!loop.active) loop();
			return state;
		}
		async function stop() {
			token++;
			running = false;
			awake(false);
			compass?.close();
			compass = null;
			draft(null);
			initial = {...initial, active:false, spots};
			go('ready');
			await C.read('placement', 'stop', '', 1, []);
		}
		const late = (promise, ms) => Promise.race([promise, sleep(ms).then(() => { throw new Error('timeout'); })]);
		async function sample() {
			try { return JSON.parse(await late(fs.read(LIVE), 4000)); }
			catch (error) {
				const state = await late(C.call('placementStatus'), 5000);
				// A reachable router without a session has restarted: open a new one and carry on with our own list.
				if (!state.active && running && left() > 5) await C.call('placement', 'start', '', 1, []);
				return state.live || {};
			}
		}
		async function loop() {
			loop.active = true;
			while (running && alive()) {
				const started = performance.now();
				if (!document.hidden) {
					try {
						const next = await sample();
						if (!running || !alive()) break;
						misses = 0;
						if (next.t && next.t !== stamp && next.score != null) {
							stamp = next.t;
							live = next;
							fresh = performance.now();
							level = level == null ? next.score : level * .5 + next.score * .5;
							tick.sample?.(next);
						}
						if (step === 'lost') go(paused || 'spots');
					} catch (error) {
						if (++misses >= 3 && !['lost','ready','timeout','done'].includes(step)) { paused = ['back','spots'].includes(step) ? step : 'spots'; go('lost'); }
					}
				}
				if (running && left() <= 0 && step !== 'ready') {
					running = false;
					awake(false);
					if (step === 'done') Kit.paint($('[data-speed]', stage), '—'); else go('timeout');
					break;
				}
				update();
				await sleep(Math.max(150, 700 - (performance.now() - started)));
			}
			loop.active = false;
		}
		async function awake(on) {
			try {
				if (on && !wake && navigator.wakeLock && !document.hidden) wake = await navigator.wakeLock.request('screen');
				if (!on && wake) { const lock = wake; wake = null; await lock.release(); }
			} catch (error) { wake = null; }
		}
		document.addEventListener('visibilitychange', () => { if (!document.hidden && running && alive()) { wake = null; awake(true); } });

		/* ---------- compass (needs HTTPS): the phone rides on the C8 and reports how far it turned ---------- */
		const sensors = window.isSecureContext && typeof DeviceOrientationEvent !== 'undefined';
		async function listen() {
			if (typeof DeviceOrientationEvent.requestPermission === 'function' && await DeviceOrientationEvent.requestPermission() !== 'granted') throw new Error('手机没有允许读取方向');
			const kind = 'ondeviceorientationabsolute' in window ? 'deviceorientationabsolute' : 'deviceorientation', track = {angle:null, total:0, rows:[], from:0};
			const heard = event => {
				const value = Number.isFinite(event.webkitCompassHeading) ? event.webkitCompassHeading : event.alpha != null ? wrap(360 - event.alpha) : null;
				if (value == null) return;
				if (track.angle != null) track.total += turned(value - track.angle);
				track.angle = value;
				if (track.from && track.rows.length < 3000) track.rows.push([Math.round(performance.now() - track.from), Math.round(value * 10) / 10]);
			};
			window.addEventListener(kind, heard);
			track.close = () => window.removeEventListener(kind, heard);
			track.restart = () => { track.total = 0; track.rows = []; track.from = performance.now(); };
			for (let i = 0; i < 30 && track.angle == null; i++) await sleep(100);
			if (track.angle == null) { track.close(); throw new Error('没有读到手机的方向'); }
			return track;
		}

		/* ---------- sound: faster ticks for a better signal ---------- */
		function hear(on) {
			sound = on;
			if (!on) return;
			const Context = window.AudioContext || window.webkitAudioContext;
			if (!Context) return;
			audio ||= new Context();
			audio.resume?.();
			if (!beep.active) beep();
		}
		async function beep() {
			beep.active = true;
			while (sound && alive()) {
				if (running && level != null && !['ready','done','lost','timeout'].includes(step) && !document.hidden) {
					const tone = audio.createOscillator(), volume = audio.createGain();
					tone.frequency.value = 500 + level * 6;
					volume.gain.value = .12;
					tone.connect(volume).connect(audio.destination);
					tone.start();
					tone.stop(audio.currentTime + .04);
				}
				await sleep(Math.max(120, 1100 - (level ?? 0) * 10));
			}
			beep.active = false;
		}

		/* ---------- drawing ---------- */
		// The background means only two things: dark, still looking; bright, this is the spot.
		function mood(score, target, hot) {
			const box = $('.cu-flow', stage);
			if (!box) return;
			Kit.cls(box, 'hot', hot);
			const t = clamp(((score ?? 35) - 35) / Math.max(1, (target ?? 70) - 35), 0, 1) * 2, i = Math.min(1, Math.floor(t));
			box.style.setProperty('--flood', hot ? 'var(--cu-f-hot)' : `color-mix(in oklab, var(--cu-f${i + 1}) ${Math.round((t - i) * 100)}%, var(--cu-f${i}))`);
		}
		function strength() {
			const known = (laps?.metric || []).filter(v => v != null);
			if (!known.length) return () => 0;
			const low = Math.min(...known), high = Math.max(...known), room = Math.max(6, high - low), floor = (low + high - room) / 2;
			return k => laps.metric[k] == null ? 0 : clamp((laps.metric[k] - floor) / room, 0, 1);
		}
		function ring() {
			const aim = step === 'aim' || step === 'aimed', power = strength(), bearing = goal?.deg;
			const label = ([deg, text]) => { const [x, y] = point(deg ? 170 : 180, deg); return html`<text class="lab" x="${x.toFixed(1)}" y="${y.toFixed(1)}">${text}</text>`; };
			const span = aim ? turned(bearing) : 0, side = Math.sign(span) || 1, end = span - side * 8;
			return html`<svg class="ring" viewBox="0 0 372 384" role="img" aria-label="${{turn:'C8 的俯视图，红针指着这一刻该朝的方向', aim:'C8 现在朝着起点，目标在' + toward(), aimed:'C8 已经对准', flat:'各方向的信号差不多'}[step]}">
				${Array.from({length:24}, (_, k) => {
					const a = k * 15 + 1.2, b = a + 12.6, on = step === 'flat' ? .5 : aim ? Math.abs(turned(k * 15 + 7.5 - bearing)) < 24 ? 1 : .24 : 0;
					return html`<path class="track" d="${wedge(98, 158, a, b)}"/><path class="hit" opacity="${laps?.metric[k] == null ? 0 : on}" d="${wedge(98, 104 + power(k) * 54, a, b)}"/>`;
				})}${[[0,'起点'],[90,'3'],[180,'6'],[270,'9']].map(label)}
				${aim ? html`<circle class="goal" cx="${point(158, bearing)[0].toFixed(1)}" cy="${point(158, bearing)[1].toFixed(1)}" r="11"/>` : ''}
				${step === 'aim' && Math.abs(span) > 40 ? html`<path class="sweep" d="M${P(80, side * 14)}A80 80 0 0 ${side > 0 ? 1 : 0} ${P(80, end)}"/><path class="sweep" d="M${P(70, end - side * 10)}L${P(80, end + side)}L${P(91, end - side * 8)}"/>` : ''}
				<g class="rot${aim && !compass ? ' snap' : ''}" data-needle style="transform:rotate(${step === 'aimed' ? bearing : 0}deg)">${step === 'flat' ? '' : html`<path class="nd-case" d="M${CX} ${CY - 44}V${CY - 150}"/><path class="nd" d="M${CX} ${CY - 44}V${CY - 150}"/>`}
				<rect class="cpe" x="${CX - 38}" y="${CY - 38}" width="76" height="76" rx="18"/><rect class="cpe-front" x="${CX - 22}" y="${CY - 33}" width="44" height="8" rx="4"/></g></svg>`;
		}
		const toward = () => goal ? hours[Math.round(wrap(goal.deg) / 30) % 12] + '点钟方向' : '';
		const byHand = () => { const d = Math.round(turned(goal.deg) / 10) * 10; return '从起点向' + (d < 0 ? '左' : '右') + '约 ' + Math.abs(d) + '°'; };
		// One scale for the dots and the live pin; it only grows when a new spot needs room.
		function scale() {
			const list = spots.map(row => row.score), low = list.length ? Math.min(...list) : 35, high = list.length ? Math.max(...list) : 60;
			const from = clamp(Math.floor((low - 12) / 10) * 10, 0, 50), to = Math.min(100, Math.max(from + 50, Math.ceil((high + 8) / 10) * 10));
			return v => clamp((v - from) / (to - from) * 100, 0, 100);
		}
		function plot() {
			const at = scale(), winner = best();
			return spots.slice().sort((a, b) => b.score - a.score).map(row => {
				const d = row.sigma || 0, added = step === 'result' && row === here;
				return html`<li${row === winner ? html` class="best"` : ''}><span class="nm${added ? ' in' : ''}">${row.label}</span><span class="tr${added ? ' in' : ''}"><i class="wh" style="left:${at(row.score - d).toFixed(1)}%;width:${(at(row.score + d) - at(row.score - d)).toFixed(1)}%"></i><i class="dt" style="left:${at(row.score).toFixed(1)}%"></i></span><span class="sc">${Math.round(row.score)}</span></li>`;
			});
		}
		function antennas() {
			const ant = live?.ant || {}, kind = Object.keys(ant).find(key => /^NR/.test(key) && ant[key]?.length) || Object.keys(ant).find(key => ant[key]?.length), values = kind ? ant[kind].slice(0, 4) : [];
			return values.length ? values.map((v, i) => html`<li><span>${chains[i]}${layouts[layout][1][i] ? ' ' + layouts[layout][1][i] : ''}</span>${Kit.cells(v, -125, -70, false)}<output>${C.minus(v)} dBm</output></li>`) : html`<li><span class="muted" style="grid-column:1/-1">模组没有报每根天线的信号</span></li>`;
		}

		/* ---------- steps ---------- */
		const cta = (go, text) => html`<button type="button" class="cta" data-w data-do="${go}"><span>${text}</span></button>`, alt = (go, text) => html`<button type="button" class="alt" data-w data-do="${go}">${text}</button>`;
		function intro() {
			const last = !initial.active && initial.spots?.length > 1 ? top(initial.spots) : null, blocked = status.enabled === false ? '模组关着，先去打开' : '';
			const q = (r, d) => [204 + r * Math.sin(d * TAU), 182 - r * Math.cos(d * TAU)].map(n => n.toFixed(1)).join(' ');
			return html`<section class="ready"><div><h1>给 C8 找个信号最好的位置</h1><ol><li><b>认准一面，转一圈</b><span>让它跟着屏幕上的红针转，约 ${LAP} 秒</span></li><li><b>搬着走走，比分数</b><span>电源线留够长，断电要重新等它联网</span></li><li><b>放到最好的那处</b><span>最长 10 分钟，随时可以结束</span></li></ol>
				<div class="go"><button type="button" class="btn primary" data-w data-do="start"${blocked ? html` disabled` : ''}>开始</button><label class="switch"><input type="checkbox" data-sound${sound ? html` checked` : ''}>提示音，信号越好响得越密</label></div>
				${blocked ? html`<p class="muted" style="margin-top:12px">${blocked}。<a href="${C.url('cellular/advanced/modem')}">去看模组</a></p>` : ''}${initial.error ? html`<p style="margin-top:12px;color:var(--cu-danger)">读不到向导状态：${initial.error}</p>` : ''}
				${last ? html`<p class="muted" style="margin-top:12px">上次最好的是${last.label}，${Math.round(last.score)} 分</p>` : ''}
				<details class="more" style="margin-top:24px"><summary>天线与指南针</summary><div class="fields" style="padding-top:12px"><div class="field"><span>天线布局</span>${Kit.seg('天线布局', Object.entries(layouts).map(([key, [text]]) => [key, text]), layout, html`data-layout`)}<small>只用来标出每根天线大概朝哪边</small></div>
				<label class="switch full"><input type="checkbox" data-compass aria-label="用手机指南针"${sensors ? '' : html` disabled`}${compass ? html` checked` : ''}><span>用手机指南针<br><small class="muted">${sensors ? '手机平放在 C8 上一起转，不用跟着红针的速度' : '需要用 HTTPS 打开本页'}</small></span></label></div></details></div>
				<figure><svg viewBox="0 0 440 360" role="img" aria-label="俯视图：手机放在 C8 旁边，C8 原地顺时针转动">${[[-78, 52], [102, 232]].map(([a, b]) => html`<path class="dg-line" d="M${q(128, a)}A128 128 0 0 1 ${q(128, b)}"/><path class="dg-line" d="M${q(115, b - 8)}L${q(128, b)}L${q(142, b - 7)}"/>`)}
				<rect class="dg-fill" x="138" y="116" width="132" height="132" rx="30"/><rect x="168" y="125" width="72" height="11" rx="5.5" fill="var(--cu-needle)"/><text x="204" y="192" text-anchor="middle" fill="var(--cu-text)" font-size="19" font-weight="650">C8</text><text class="dg-note" x="204" y="106" text-anchor="middle">认准这一面</text>
				<g transform="rotate(9 384 226)"><rect class="dg-fill" x="350" y="166" width="68" height="126" rx="13"/><rect x="357" y="174" width="54" height="110" rx="7" fill="var(--cu-q5)"/><circle cx="384" cy="229" r="17" fill="none" stroke="#fff" stroke-width="5" stroke-dasharray="2.6 1.85"/><path d="M384 229l12-13" stroke="var(--cu-f-needle)" stroke-width="3" stroke-linecap="round"/></g>
				<text class="dg-note" x="376" y="318" text-anchor="middle">手机放旁边，别动</text></svg></figure></section>`;
		}
		function copy() {
			const b = best(), first = spots.length === 1 && here === b, other = here && rival(), gap = here && other ? Math.round(here.score) - Math.round(other.score) : 0;
			const drop = settled && b ? Math.round(b.score) - Math.round(settled.score) : 0;
			return {
				turn:compass ? ['让它慢慢转一圈', '手机平放在 C8 上一起转，已经转了 0°'] : ['认准的那面，跟着红针转', '手机放着别动，还有 ' + LAP + ' 秒'],
				aim:goal && ['转到' + toward(), byHand() + '，边转边看分数'],
				aimed:['对准了，就停在这', '接下来搬动时，也保持这个朝向'],
				flat:laps?.failed ? ['这一圈没测出来', '采样不够或没转满，可以再转一次，也可以直接比位置'] : ['朝向影响不大', '各方向差不多，换位置更有用'],
				spots:['搬着 C8 走走看', '保持朝向。红针越过白点，画面会亮起来'],
				measure:[spots.length ? '先别动' : '先记下现在这里', '别碰它，还有 ' + HOLD + ' 秒，趁现在选一下这是哪'],
				result:first ? ['起点记好了，' + Math.round(b.score) + ' 分', '搬到下一处，和它比一比'] : gap >= NEAR ? [here.label + '更好，高 ' + gap + ' 分', '可以沿这个方向再试一处'] : gap > -NEAR ? ['和' + (other?.label || '刚才') + '差不多', '试试靠窗或者放高一点，差别会更明显'] : ['这里低 ' + -gap + ' 分', '目前最好的还是' + other?.label],
				back:b && ['搬回' + b.label, '保持朝向，回到 ' + Math.round(b.score) + ' 分左右就对了'],
				done:b && (drop >= NEAR ? ['放在' + b.label + '，现在 ' + Math.round(settled.score) + ' 分', '比刚才低 ' + drop + ' 分，多半是朝向变了，慢慢转一点看看'] : ['放好了，就在' + b.label, '朝向保持现在这样，不用再动']),
				lost:['和 C8 断开了', '看看 C8 的灯还亮不亮，手机是不是还连着它的 Wi‑Fi'],
				timeout:['10 分钟到了，先停一下', b ? '目前最好的是' + b.label + '，' + Math.round(b.score) + ' 分' : '还没有记下位置']
			}[step];
		}
		function controls() {
			const b = best(), won = here && here === b && spots.length > 1;
			if (step === 'measure') {
				const used = new Set(spots.map(row => row.label)), list = names.filter(n => !used.has(n)).slice(0, 5);
				return html`<div class="chips" role="group" aria-label="这里是哪">${[...list, '其他…'].map(n => html`<button type="button" data-do="name" data-name="${n}" aria-pressed="false">${n}</button>`)}</div><input class="name" maxlength="20" placeholder="位置名" aria-label="位置名" hidden><button type="button" class="cta" data-save-spot data-do="record" disabled><i></i><span>测量中</span></button>`;
			}
			return {
				turn:alt('spots', '跳过，直接比位置'), aim:html`${cta('spots', '转好了，去比位置')}${alt('turn', '再转一次')}`, aimed:html`${cta('spots', '去比位置')}${alt('turn', '再转一次')}`, flat:html`${cta('spots', '去比位置')}${alt('turn', '再转一次')}`,
				spots:html`${cta('measure', '停在这里，测 ' + HOLD + ' 秒')}${b ? alt('back', '够了，用' + b.label) : ''}`,
				result:html`${cta('spots', '再去下一处')}${won ? alt('stay', '就放这里') : spots.length > 1 ? alt('back', '搬回' + b.label) : ''}`,
				back:html`<button type="button" class="cta" data-placed data-do="settle" disabled><span>等信号…</span></button>${alt('settle', '先放这里')}`,
				done:html`${cta('finish', '完成')}${alt('spots', '再比几个地方')}`,
				lost:html`<button type="button" class="cta" disabled><span>正在重新连接…</span></button>${alt('close', '先结束')}`,
				timeout:html`${b ? cta('resume', '搬回' + b.label) : ''}${alt('finish', '重新开始')}`
			}[step];
		}
		function instrument() {
			if (['turn','aim','aimed','flat'].includes(step)) return html`<div class="dial">${ring()}<p>${step === 'aim' && goal.score != null ? html`现在 <b data-score>—</b>，对准时约 ${Math.round(goal.score)}` : html`信号 <b data-score>—</b>`}</p></div>`;
			if (step === 'done') {
				const first = spots[0], gain = settled && first ? Math.round(settled.score) - Math.round(first.score) : 0;
				return html`<div class="sum"><div class="big">${Math.round(settled.score)}</div><p class="from">${spots.length > 1 && best() !== first ? html`比一开始的${first.label} <b>${gain >= 0 ? '高' : '低'} ${Math.abs(gain)} 分</b>` : '一开始的位置就是最好的'}</p>
					<dl><div><dt>RSRP</dt><dd>${settled.rsrp == null ? '—' : C.minus(Math.round(settled.rsrp)) + ' dBm'}</dd></div><div><dt>SINR</dt><dd>${settled.sinr == null ? '—' : C.minus(Math.round(settled.sinr)) + ' dB'}</dd></div><div><dt>下载</dt><dd data-speed><button type="button" class="test" data-w data-do="speed">测速</button></dd></div></dl></div>`;
			}
			const still = ['lost','timeout'].includes(step);
			return html`<div class="board">${still ? html`<p style="margin-bottom:14px;color:var(--fg2)">${spots.length ? '记过的位置' : ''}</p>` : html`<div class="live-num"><div><span class="now">${step === 'result' ? '这里' : '现在'}</span><strong data-score>—</strong></div><p><span data-than></span><b data-diff></b></p></div>`}
				<div class="plot"><ul data-rows>${plot()}</ul>${still || !spots.length ? '' : html`<div class="pin"><i data-pin></i></div>`}</div></div>`;
		}
		function go(next) {
			step = next;
			token++;
			tick.sample = tick.frame = null;
			if (next === 'done' || next === 'timeout') draft(null);
			if (next === 'ready') { here = settled = null; Kit.paint(stage, intro()); return; }
			const [title, note] = copy(), at = {turn:0, aim:0, aimed:0, flat:0, done:2}[step] ?? (step === 'back' ? 2 : 1), timed = ['spots','measure','result','back'].includes(step);
			Kit.paint(stage, html`<section class="flow" data-step="${step}"><div class="instr">${instrument()}</div>
				<div class="fbar"><ol class="steps">${['朝向','位置','完成'].map((n, i) => html`<li data-s="${i < at ? 'done' : i === at ? 'now' : 'next'}"${i === at ? html` aria-current="step"` : ''}>${n}</li>`)}</ol><span class="left">${timed ? html`向导 <span data-clock>${clock(left())}</span> 后结束` : ''}</span>
				<span class="tools"><button type="button" class="icon-btn" data-do="sound" aria-pressed="${sound ? 'true' : 'false'}" aria-label="提示音"${['done','timeout'].includes(step) ? html` hidden` : ''}>${sound ? Kit.icons.sound : Kit.icons.mute}</button><button type="button" class="icon-btn" data-do="close" aria-label="结束向导">${Kit.icons.close}</button></span></div>
				<div class="copy" aria-live="polite"><h1>${title}</h1><p>${note}</p></div><div class="ctl">${controls()}${['done','lost','timeout'].includes(step) ? '' : html`<details class="ant" data-keep="ant"><summary>四根天线</summary><ul data-ants></ul></details>`}</div></section>`);
			$('.cu-copy p', stage).setAttribute('data-note', '');
			({turn, aim, measure})[step]?.();
			update();
		}
		const note = text => { const node = $('[data-note]', stage); if (node && node.textContent !== text) node.textContent = text; };
		const put = (selector, text) => { const node = $(selector, stage); if (node && node.textContent !== String(text)) node.textContent = text; };

		// Everything that follows the live signal, whichever step is showing.
		function update() {
			if (!alive() || step === 'ready') return;
			const b = best(), old = live && performance.now() - fresh > 8000, at = old ? null : level;
			put('[data-clock]', clock(left()));
			if ($('[data-ants]', stage) && $('.cu-ant', stage).open) Kit.paint($('[data-ants]', stage), antennas());
			if (['turn','aim','aimed','flat'].includes(step)) { put('[data-score]', at == null ? '—' : Math.round(at)); mood(at, goal?.score ?? 70, step === 'aimed'); return; }
			if (step === 'done') { mood(settled.score, b.score, b.score - settled.score < NEAR); return; }
			if (['lost','timeout'].includes(step)) { mood(35, 70, false); return; }
			const target = step === 'result' ? rival() : b, shown = step === 'result' && here ? here.score : at;
			put('[data-score]', shown == null ? '—' : Math.round(shown));
			$('[data-pin]', stage)?.style.setProperty('--live', shown == null ? 0 : scale()(shown).toFixed(1));
			if (shown == null) { put('[data-than]', old ? 'C8 没有新数据' : '等待信号'); put('[data-diff]', ''); mood(35, 70, false); return; }
			const gap = target ? Math.round(shown) - Math.round(target.score) : 0, near = !!target && Math.abs(gap) < NEAR, up = !!target && gap >= NEAR;
			put('[data-than]', !target ? '' : step === 'back' ? '目标' : near ? '和' + target.label : '比' + target.label + (gap > 0 ? '高' : '低'));
			put('[data-diff]', !target ? '' : step === 'back' ? Math.round(target.score) + ' 分' : near ? '差不多' : Math.abs(gap) + ' 分');
			mood(shown, target?.score, step === 'back' ? near || up : up);
			if (step === 'spots') {
				put('.cu-copy h1', up ? '这里更好，先停下' : '搬着 C8 走走看');
				note(up ? '比' + target.label + '高 ' + gap + ' 分，测 ' + HOLD + ' 秒记下来' : '保持朝向。红针越过白点，画面会亮起来');
				const settleFor = $('.cu-alt[data-do="back"]', stage);
				if (settleFor) settleFor.style.visibility = up ? 'hidden' : '';
			}
			if (step !== 'back') return;
			const there = near || up, button = $('[data-placed]', stage);
			put('.cu-copy h1', there ? '到位了' : '搬回' + b.label);
			note(there ? '放稳，保持这个朝向' : '保持朝向，回到 ' + Math.round(b.score) + ' 分左右就对了');
			button.disabled = !there;
			put('[data-placed] span', there ? '放好了' : '还差 ' + -gap + ' 分');
		}
		function tick() {
			const mine = token;
			const run = now => { if (mine === token && alive() && tick.frame && tick.frame(now) !== false) requestAnimationFrame(run); };
			requestAnimationFrame(run);
		}

		async function turn() {
			const mine = token;
			laps = {metric:Array(24).fill(null), score:Array.from({length:24}, () => [])};
			goal = null;
			note(compass ? '正在准备' : '马上开始，先扶好');
			try { await C.call('placement', 'rotate_start', '', 1, []); }
			catch (error) { if (mine === token) { Kit.toast(Kit.message(error), true); laps.failed = true; go('flat'); } return; }
			if (mine !== token) return;
			const from = performance.now();
			compass?.restart();
			const angle = () => compass ? compass.total : (performance.now() - from) / 1000 / LAP * 360;
			tick.sample = row => {
				const k = Math.floor(wrap(angle()) / 15) % 24, value = mean(Object.values(row.ant || {}).find(v => v?.length) || []) ?? row.rsrp;
				if (value != null) laps.metric[k] = laps.metric[k] == null ? value : laps.metric[k] * .6 + value * .4;
				laps.score[k].push(row.score);
				const power = strength();
				$$('.cu-hit', stage).forEach((node, i) => { if (laps.metric[i] == null) return; node.setAttribute('d', wedge(98, 104 + power(i) * 54, i * 15 + 1.2, i * 15 + 13.8)); node.setAttribute('opacity', (.42 + .58 * power(i)).toFixed(2)); });
			};
			tick.frame = () => {
				const deg = angle(), spent = (performance.now() - from) / 1000;
				$('[data-needle]', stage).style.transform = `rotate(${deg}deg)`;
				note(compass ? '手机平放在 C8 上一起转，已经转了 ' + Math.round(Math.abs(deg)) + '°' : '手机放着别动，还有 ' + Math.max(0, Math.ceil(LAP - spent)) + ' 秒');
				if (compass ? Math.abs(deg) < 358 && spent < 90 : spent < LAP) return true;
				finish();
				return false;
			};
			tick();
			async function finish() {
				note('正在算哪个方向最好');
				let result = {};
				try { result = (await C.call('placement', 'rotate_stop', '', 1, compass ? compass.rows : [])).rotation || {}; }
				catch (error) { Kit.toast(Kit.message(error), true); }
				if (mine !== token) return;
				laps.failed = !result.ok;
				if (!result.ok || !result.significant || !Number.isFinite(result.best_deg)) return go('flat');
				// best_deg counts along the direction the user turned; the ring is clockwise.
				const deg = wrap(compass && compass.total < 0 ? -result.best_deg : result.best_deg);
				const around = laps.score.flatMap((rows, k) => Math.abs(turned(k * 15 + 7.5 - deg)) < 24 ? rows : []);
				goal = {deg, score:mean(around)};
				go(Math.abs(turned(deg)) <= 15 ? 'aimed' : 'aim');
			}
		}
		// Without a compass the angle is unknown, so arriving means the score came back to what the lap heard there.
		function aim() {
			const seen = [];
			if (compass) {
				tick.frame = () => {
					const deg = compass.total;
					$('[data-needle]', stage).style.transform = `rotate(${deg}deg)`;
					if (Math.abs(turned(deg - goal.deg)) > 8) return true;
					go('aimed');
					return false;
				};
				return tick();
			}
			tick.sample = row => {
				seen.push(row.score);
				const start = mean(seen.slice(0, 3)), now = mean(seen.slice(-3)), rise = goal.score == null ? Infinity : Math.max(2, (goal.score - start) * .6);
				if (seen.length > 6 && now >= goal.score - 1 && now - start >= rise) go('aimed');
			};
		}
		function measure() {
			const from = performance.now(), field = $('.cu-name', stage), button = $('[data-save-spot]', stage), bar = $('i', button);
			measure.over = false;
			field.oninput = () => measure.over && label();
			tick.frame = now => {
				const spent = clamp((now - from) / 1000, 0, HOLD);
				bar.style.setProperty('--p', spent / HOLD);
				note('别碰它，还有 ' + Math.ceil(HOLD - spent) + ' 秒' + (picked() ? '' : '，趁现在选一下这是哪'));
				if (spent < HOLD) return true;
				measure.over = true;
				if (picked()) { record(); return false; }
				button.disabled = !Kit.writable();
				bar.style.setProperty('--p', 0);
				put('.cu-copy h1', '测好了，这里是哪');
				note('C8 先别动，选完再搬');
				label();
				return false;
			};
			tick();
		}
		function picked() {
			const name = $('.cu-chips [aria-pressed="true"]', stage)?.dataset.name;
			return name === '其他…' ? $('.cu-name', stage).value.trim() : name;
		}
		const fallback = () => spots.length ? '位置 ' + (spots.length + 1) : '起点';
		function label() { put('[data-save-spot] span', picked() ? '记下' : '先记成' + fallback()); }
		async function record() {
			const mine = token, button = $('[data-save-spot]', stage), base = picked() || fallback();
			let name = base;
			for (let n = 2; spots.some(row => row.label === name); n++) name = base + ' ' + n;
			button.disabled = true;
			put('[data-save-spot] span', '正在记');
			for (let tries = 0;; tries++) {
				try {
					const reply = await C.call('placement', 'spot', name, 1, []);
					if (mine !== token) return;
					here = {...reply.comparison, label:name};
					spots = [...spots, here];
					keep();
					return go('result');
				} catch (error) {
					if (mine !== token) return;
					// The modem answers slowly at times; give it a little longer before giving up.
					if (tries < 3 && /采样不足/.test(Kit.message(error))) { note('信号数据还不够，再等几秒'); await sleep(3000); if (mine !== token) return; continue; }
					Kit.toast(Kit.message(error), true);
					button.disabled = false;
					return label();
				}
			}
		}
		const actions = {
			async start() {
				await begin();
				spots = [];
				draft(null);
				here = settled = goal = laps = null;
				go('turn');
			},
			turn() { go('turn'); },
			async spots() {
				if (!running) await begin();          // the session ran out on the last screen
				if (spots.length) keep();
				here = settled = null;
				go(spots.length ? 'spots' : 'measure');
			},
			measure() { go('measure'); },
			back() { go('back'); },
			stay() { settled = here; go('done'); },
			settle() { const b = best(); settled = level == null ? b : {score:level, rsrp:live?.rsrp, sinr:live?.sinr}; go('done'); },
			async resume() { await begin(); go('back'); },
			finish() { return stop(); },
			close() { return stop(); },
			record() { return record(); },
			name(button) {
				for (const node of $$('.cu-chips button', stage)) node.setAttribute('aria-pressed', String(node === button));
				const field = $('.cu-name', stage), other = button.dataset.name === '其他…';
				field.hidden = !other;
				if (other) { field.focus(); if (measure.over) label(); }
				else if (measure.over) return record();
			},
			sound(button) {
				hear(!sound);
				button.setAttribute('aria-pressed', String(sound));
				Kit.paint(button, sound ? Kit.icons.sound : Kit.icons.mute);
			},
			async speed(button) {
				const box = button.parentNode;
				button.textContent = '测速中…';
				try { box.textContent = (await C.call('placement', 'speedtest', '', 1, [])).mbps + ' Mbps'; }
				catch (error) { button.textContent = '测速'; throw error; }
			}
		};
		Kit.on(root, actions);
		root.addEventListener('choose', event => { if (event.target.matches('[data-layout]')) memory({kind:layout = event.detail.value}); });
		root.addEventListener('change', async event => {
			const node = event.target;
			if (node.matches('[data-sound]')) hear(node.checked);
			if (!node.matches('[data-compass]')) return;
			compass?.close();
			compass = null;
			if (!node.checked) return;
			node.disabled = true;
			try { compass = await listen(); }
			catch (error) { node.checked = false; Kit.toast(Kit.message(error), true); }
			node.disabled = false;
		});

		// Pick up a session that is still running, or one the router lost while this tab still knows its spots.
		const kept = draft();
		if (kept && kept.spots.length >= spots.length) spots = kept.spots;
		if (kept && !initial.active && !initial.error && Kit.writable()) {
			go('spots');
			begin().catch(error => { Kit.toast(Kit.message(error), true); go('ready'); });
		} else if (initial.active && Kit.writable()) {
			adopt(initial);
			fresh = performance.now();
			awake(true);
			go(spots.length ? 'spots' : 'measure');
			loop();
		} else go('ready');
		return root;
	}
}, C.nobuttons));
