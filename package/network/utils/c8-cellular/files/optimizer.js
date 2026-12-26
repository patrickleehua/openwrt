'use strict';
'require view';
'require c8cell.dashboard as C';
'require cellular.ui-kit as Kit';

const html = Kit.html, $ = Kit.$, $$ = Kit.$$;
const presets = [
	['deepseek','DeepSeek','openai_chat_completions','https://api.deepseek.com/v1'],
	['bailian','阿里云百炼','openai_chat_completions','https://dashscope.aliyuncs.com/compatible-mode/v1'],
	['ark','火山方舟','openai_chat_completions','https://ark.cn-beijing.volces.com/api/v3'],
	['kimi','Kimi 月之暗面','openai_chat_completions','https://api.moonshot.cn/v1'],
	['glm','智谱 GLM','openai_chat_completions','https://open.bigmodel.cn/api/paas/v4'],
	['anthropic','Anthropic','anthropic_messages','https://api.anthropic.com'],
	['openai','OpenAI','openai_responses','https://api.openai.com/v1'],
	['custom','自定义','openai_chat_completions','']
];
const protocols = [['openai_chat_completions','OpenAI Chat Completions'],['openai_responses','OpenAI Responses'],['anthropic_messages','Anthropic Messages']];
const jsonModes = [['prompt','用提示词约束'],['object','JSON 对象'],['schema','JSON Schema']];
const efforts = [['','默认'],['low','低'],['medium','中'],['high','高']];
const regions = [['CN','中国大陆'],['HK','中国香港'],['TW','中国台湾'],['JP','日本'],['SG','新加坡'],['US','美国'],['GB','英国'],['DE','德国']];
const exchanges = {decide:'决策请求', policy:'策略请求', report:'统计上报', direct:'决策请求', test:'测试连接'};
const triggers = {manual:'手动', hourly:'每小时', startup:'启动时读取', expired:'策略过期', perf_drop:'质量下降', cell_change:'首选小区不可用', trial_done:'试运行结束', guard_unlock:'断网解锁'};
const pages = [['','运行'],['why','判断依据'],['wifi','无线信道'],['settings','设置']];
// IMEI/IMSI are 15 digits, ICCID 19-20: none of these may ever appear in what leaves the router.
const IDENTIFIER = /(^|[^0-9])[0-9]{15,20}([^0-9]|$)/;
const fixed = (value, digits = 0) => value == null || !Number.isFinite(Number(value)) ? '—' : Number(value).toFixed(digits);
const normal = url => String(url || '').trim().replace(/\/+$/, '').toLowerCase();
const origin = url => { try { return new URL(url).origin; } catch (error) { return ''; } };
const hour = h => String(h).padStart(2, '0');
const pretty = value => {
	if (typeof value !== 'string') return JSON.stringify(value, null, 2);
	try { return JSON.stringify(JSON.parse(value), null, 2); } catch (error) { return value; }
};

return view.extend(Object.assign({
	load() {
		return Promise.all([C.read('optStatus'), C.read('optInsights'), C.read('extrasStatus'), Kit.styles()]);
	},
	render([data, facts, extra]) {
		let s = data.settings || {}, st = data.status || {}, log = data.log || [], day = '', dirtyWifi = false, loaded = !!data.settings, edits = 0;
		const link = C.url('cellular/optimizer');
		const tab = () => pages.some(([key]) => key && '#' + key === location.hash) ? location.hash.slice(1) : '';
		const root = Kit.view(html`<div class="head"><h1>智能优化</h1>${Kit.seg('工作模式', [['off','关闭'],['suggest','只建议'],['auto','自动']], s.mode || 'off', html`data-mode`)}</div>
			<nav class="tabs" aria-label="智能优化">${pages.map(([key, text]) => html`<a href="${link}${key ? '#' + key : ''}" data-do="tab" data-tab="${key}">${text}</a>`)}</nav>
			<div data-page="">
				<section class="verdict" data-verdict aria-live="polite"></section><div data-wait></div>
				<section class="panel lanes" data-lanes><div class="sec-title"><h2 data-lanes-title></h2>${Kit.seg('统计日', [['wd','工作日'],['we','周末']], '', html`data-day`, true)}</div><div data-draw data-lanes-plot></div>
				<div class="legend"><span>历史质量 差<span class="ramp">${[0,1,2,3,4,5,6].map(i => html`<i style="background:var(--cu-q${i})"></i>`)}</span>好</span><span><span class="sizes"><i style="width:7px;height:7px"></i></span>小块，样本还少</span>
				<span data-today><svg width="26" height="8" aria-hidden="true"><path class="route" d="M2 4h22"/></svg>今天用过的</span><span data-next><svg width="26" height="8" aria-hidden="true"><path class="route route-next" d="M2 4h24"/></svg>接下来想换到</span></div></section>
				<div class="two" data-two><section><div class="sec-title"><h2>换过去会不会更好</h2><small class="muted">曲线是模型预测的质量</small></div><div class="ridges" data-draw data-ridges></div><ul class="checks" data-checks></ul></section>
				<section><div class="sec-title"><h2>最近动作</h2><a href="${link}#why" data-do="tab" data-tab="why">全部记录</a></div><ul class="log" data-brief></ul></section></div>
				<div class="foot-actions" data-foot></div></div>
			<div data-page="why" hidden><section class="block" data-facts></section>
				<div class="two" style="margin-top:0;border-top:1px solid var(--cu-hairline);padding-top:28px"><section data-model></section><section><div class="sec-title"><h2>全部记录</h2></div><ul class="log" data-log></ul></section></div>
				<section class="block" style="margin-top:28px;border-top:1px solid var(--cu-hairline)" data-cloud></section></div>
			<div data-page="wifi" hidden><div class="wifi-bar"><label class="switch"><input type="checkbox" data-w data-wifi="enabled">检查 Wi‑Fi 信道</label><label class="switch"><input type="checkbox" data-w data-wifi="dfs">允许 DFS 信道</label>
				<label class="switch">地区 <select class="sel" data-w data-region></select></label><button type="button" class="btn" data-w data-do="scan">立即扫描</button></div><p class="muted" style="margin-top:10px" data-wifi-mode></p>
				<div class="bands" data-bands></div><div class="foot-actions" style="margin-top:20px;border:0;padding:0"><span class="muted" data-wifi-note></span><button type="button" class="btn quiet" style="margin-left:auto" data-w data-do="diagnose">诊断信息</button></div></div>
			<div data-page="settings" hidden>${settingsForm()}</div>`,
			{tab(button, event) { event.preventDefault(); history.replaceState(history.state, '', button.getAttribute('href')); show(); window.scrollTo?.({top:0}); },
			release, resume, speed, trace, scan, diagnose, save, undo, models, test, enable() { setMode('suggest'); }});
		const mode = $('[data-mode]', root), days = $('[data-day]', root), lanesPlot = $('[data-lanes-plot]', root), ridgePlot = $('[data-ridges]', root);

		/* ---------- headline ---------- */
		const plain = label => C.labelName(label);
		const name = label => label === '自动选网' ? '自动选网' : plain(label);
		const analysis = () => facts.analysis, choice = () => analysis()?.choice || {};
		const wants = () => ['switch','explore','unlock'].includes(choice().action);
		// How many hours of any cell were already seen; below this there is nothing to compare yet.
		const learned = () => (facts.lanes?.cells || []).reduce((most, row) => Math.max(most, ['wd','we'].reduce((n, key) => n + (row[key] || []).filter(Boolean).length, 0)), 0);
		function verdict() {
			const current = name(st.config?.label), minutes = s.decision_minutes || 5;
			if (data.error) return ['暂时读不到优化状态', data.error];
			if (s.mode === 'off') return ['智能优化没有打开', '打开后先观察每个小区在不同时段的表现。选“只建议”不会改动网络，选“自动”会在更好的时候换过去，变差就退回。'];
			if (!st.observed) return ['正在等优化服务启动', '一般几秒钟就好。'];
			if (C.held(extra)) { const {title, note} = C.holdText(extra); return [title, note + '这段时间不判断也不切换。']; }
			if (st.trial) {
				const t = st.trial, to = name(t.target), from = name(t.previous);
				if (t.phase === 'observe') return ['正在换到 ' + to, '等它恢复上网，最多 3 分钟。连不上就退回 ' + from + '。'];
				return ['正在试用 ' + to + '，还要观察 ' + Math.max(1, Math.ceil((t.evaluate_seconds - (t.evaluated || 0)) / 60)) + ' 分钟', '已经恢复上网。掉线超过 1 分钟，或者质量没有变好，会自动退回 ' + from + '。'];
			}
			if (st.pause_until) return ['自动优化暂停到 ' + C.when(st.pause_until), '现在用的是 ' + current + '。暂停期间还会继续学习，不会改动网络。'];
			if (/^(数据不足|等待数据)/.test(st.decision?.text || '') || !analysis()) return [learned() ? '链路还没稳定，先不判断' : '刚开始采样，先攒几分钟', '现在用的是 ' + current + '。每隔 ' + minutes + ' 分钟判断一次。'];
			const c = choice(), to = name(c.target_label), next = '约 ' + C.when(st.decision.t + 60 * minutes) + ' 做下一次判断';
			if (wants()) {
				const why = reasonOf(c);
				if (c.blocked) return ['想换到 ' + to + '，还要等一等', why + '不过' + c.blocked.replace('该小区', '它') + '。' + next + '。'];
				const [got, need] = (c.confirmations || '').split('/').map(Number);
				if (got < need) return ['正在用 ' + current + '，再确认 ' + (need - got) + ' 次就' + (s.mode === 'auto' ? '换到 ' : '建议换到 ') + to, why + next + (s.mode === 'auto' ? '，换过去先试运行，变差会自动退回。' : '。')];
				if (s.mode === 'suggest') return ['建议换到 ' + to, why + '现在是只建议模式，不会自己换。可以改成自动，或者到网络锁定里手动换。'];
				return ['准备换到 ' + to, why + '换过去先试运行，变差会自动退回。'];
			}
			if (/^已(换到|回退到|恢复)/.test(st.decision.text)) return ['正在用 ' + current, C.shorten(st.decision.text) + '。' + next + '。'];
			if (learned() < 4) return ['开始学习了，先攒够样本再比较', '候选小区在同一时段有过样本，或者总共攒够 50 个样本，才会给出建议。周末和工作日分开学。'];
			const others = (analysis().candidates || []).filter(row => !row.current).length;
			return ['正在用 ' + current + '，暂时没有更好的', (others ? '附近还有 ' + others + ' 个小区可以比较，都不够好到值得换。' : '附近没有别的小区可以换。') + next + '。'];
		}
		function reasonOf(c) {
			const rows = analysis().candidates || [], to = rows.find(row => row.label === c.target_label);
			if (c.action === 'explore') return '判断模型拿不准，想试一次看看。';
			if (to?.expected != null) return '预计 ' + fixed(to.expected) + ' 分，现在 ' + fixed(analysis().q_now) + ' 分。';
			return C.shorten(c.reason).replace(/。?$/, '。');
		}
		const stat = (label, value, unit, lead) => html`<div${lead ? html` class="lead"` : ''}><dt>${label}</dt><dd>${value}${value !== '—' && unit ? html`<small>${unit}</small>` : ''}</dd></div>`;
		function showRun() {
			const off = s.mode === 'off', k = st.kpi || {}, cell = st.serving || {}, [title, note] = verdict(), trial = st.trial;
			Kit.paint($('[data-verdict]', root), html`<div><h2>${Kit.clauses(title)}</h2><p>${note}</p>${off && !data.error ? html`<p style="margin-top:18px"><button type="button" class="btn primary" data-w data-do="enable">先观察，只给建议</button></p>` : st.pause_until && !off ? html`<p style="margin-top:18px"><button type="button" class="btn" data-w data-do="resume">现在就恢复</button></p>` : ''}</div>
				${off || !st.observed ? '' : html`<dl class="stats">${stat('链路质量', fixed(k.q), '', true)}${trial ? stat('换之前', fixed(trial.baseline)) : stat('SINR', C.minus(cell.sinr ?? null), 'dB')}${stat('延迟 p95', fixed(k.rtt95), 'ms')}${stat('丢包', k.loss == null ? '—' : String(+Number(k.loss).toFixed(1)), '%')}</dl>`}`);
			const spent = trial?.phase === 'evaluate' ? trial.evaluated || 0 : null, whole = trial?.evaluate_seconds || 900;
			Kit.paint($('[data-wait]', root), spent == null ? '' : html`<section class="panel waitbar">${Kit.cells(spent, 0, whole)}<p><span>已观察 ${Math.floor(spent / 60)} 分钟</span><span>满 ${Math.round(whole / 60)} 分钟就定下来</span></p></section>`);

			const lanes = facts.lanes, plotted = !off && learned() > 0;
			$('[data-lanes]', root).hidden = !plotted;
			if (plotted) {
				const set = day || lanes.day, today = set === lanes.day;
				Kit.choose(days, set);
				for (const button of $$('button', days)) button.textContent = (button.dataset.v === lanes.day ? '今天，' : '') + (button.dataset.v === 'wd' ? '工作日' : '周末');
				$('[data-lanes-title]', root).textContent = (today ? '' : set === 'wd' ? '工作日，' : '周末，') + '每个小时哪个小区好';
				$('[data-today]', root).hidden = !today || !lanes.route?.length;
				$('[data-next]', root).hidden = !today || !upcoming();
				lanesPlot.redraw?.();
			}
			const rivals = ridgeRows(), gates = checks();
			$('[data-two]', root).hidden = off;
			$('[data-two] > section', root).hidden = !rivals.length || !!trial;
			if (rivals.length) ridgePlot.redraw?.();
			Kit.paint($('[data-checks]', root), gates);
			Kit.paint($('[data-brief]', root), records(log.slice(0, 4)));
			const locked = st.config?.label && st.config.label !== '自动选网';
			Kit.paint($('[data-foot]', root), off ? '' : html`${trial ? html`<span class="muted">试运行时先别搬动 C8，不然分不清是谁的功劳。</span>` : s.speedtest_url ? html`<button type="button" class="btn" data-w data-do="speed" data-keep="speed">立即测速</button>` : ''}
				${!trial && learned() < 4 ? html`<span class="muted">先把 C8 放到信号好的地方，学到的结果更有用。</span><a class="btn quiet" href="${C.url('cellular/placement')}">去摆放</a>` : ''}
				${st.pause_until && !locked ? '' : html`<button type="button" class="btn danger" data-w data-do="release" data-keep="release">${trial ? '停止试用，解除锁定并暂停 24 小时' : locked ? '解除小区锁定，并暂停 24 小时' : '暂停 24 小时'}</button>`}`);
		}
		// The gates run in this order and stop at the first that fails, so the ones after it are simply not known.
		function checks() {
			const c = choice();
			if (!wants() || c.action === 'unlock' || st.trial) return '';
			const [got, need] = (c.confirmations || '').split('/').map(Number), order = [['勿扰', '不在勿扰时段'], ['距上次', '距上次切换够久了'], ['次数上限', '没到切换次数上限'], ['冷却', '目标小区不在冷却'], ['流量', '当前流量不大']];
			const failed = c.blocked ? order.findIndex(([word]) => c.blocked.includes(word)) : order.length;
			return html`${need > 1 ? html`<li><span class="pips" aria-hidden="true">${Array.from({length:need}, (_, i) => html`<i${i < got ? html` class="on"` : ''}></i>`)}</span>已确认 ${got} 次，共需 ${need} 次</li>` : ''}
				${order.slice(0, Math.max(0, failed)).filter((row, i) => i !== 2 && i !== 3).map(([, text]) => html`<li>${Kit.icons.check}${text}</li>`)}${c.blocked ? html`<li><b>${c.blocked}</b></li>` : ''}`;
		}
		// "切换到 NR 1/2：原因" reads as a title and its explanation.
		function records(rows) {
			if (!rows.length) return html`<li><p>还没有记录</p></li>`;
			return rows.map(row => {
				const text = C.shorten(row.msg), at = text.indexOf('：');
				return html`<li${['guard','error'].includes(row.kind) ? html` class="bad"` : ''}><time datetime="${new Date(row.t * 1000).toISOString()}">${C.when(row.t).replace(/ (?=\d\d:)/, '\n')}</time><div><b>${at > 0 ? text.slice(0, at) : text}</b>${at > 0 ? html`<p>${text.slice(at + 1)}</p>` : ''}</div></li>`;
			});
		}

		/* ---------- lanes: rows are cells, columns the 24 hours ---------- */
		const upcoming = () => !st.trial && !st.pause_until && wants() ? choice().target_label : null;
		function laneSub(row, small) {
			const cell = C.parseLabel(row.label);
			if (row.label === st.trial?.target) return '正在试用';
			if (row.current) return '正在用' + (row.rsrp != null && !small ? '，' + C.minus(row.rsrp) + ' dBm' : '');
			if (!cell) return '由模组决定';
			return C.rat(cell.technology) + (small ? '' : row.rsrp != null ? '，' + C.minus(row.rsrp) + ' dBm' : '，现在收不到');
		}
		function drawLanes(W) {
			const lanes = facts.lanes;
			if (!lanes) return '';
			const set = day || lanes.day, today = set === lanes.day, rows = lanes.cells, now = lanes.now, small = W < 640;
			const L = small ? 78 : 142, R = small ? 0 : 58, top = 34, H = small ? 34 : 46, cw = (W - L - R) / 24, x = h => L + h * cw, y = i => top + (i + .5) * H;
			const at = label => rows.findIndex(row => row.label === label), events = [];
			const route = today ? (lanes.route || []).map(([t, label]) => [t, label == null ? -1 : at(label)]) : [];
			if (!small) for (let i = 1; i < route.length; i++) {
				if (route[i][1] < 0 || route[i - 1][1] < 0) continue;
				const back = route[i + 1], brief = back && back[1] === route[i - 1][1] && back[0] - route[i][0] < .6;
				const text = C.hm(new Date(2000, 0, 1, 0, Math.round(route[i][0] * 60))) + (brief ? ' 试了 ' + Math.max(1, Math.round((back[0] - route[i][0]) * 60)) + ' 分钟后退回' : ' 换');
				events.push([x(route[i][0]), text, brief ? 74 : 30]);
				if (brief) i++;
			}
			const notes = events.length ? 26 : 0, height = top + rows.length * H + 6 + notes;
			const hours = [0,3,6,9,12,15,18,21].filter(h => !today || Math.abs(h + .5 - now) > (small ? 3.4 : 1.4));
			const tile = (cell, h, i) => {
				const cx = x(h) + cw / 2, k = !cell ? 0 : cell[1] >= 2 ? 1 : .5;
				if (!k) return html`<circle cx="${cx.toFixed(1)}" cy="${y(i)}" r="1.6" fill="var(--cu-up)" opacity=".45"/>`;
				const w = (cw - 2) * (small && k < 1 ? .62 : k), t = Math.min(H - 10, cw * 1.6) * (small && k < 1 ? .5 : k);
				return html`<rect class="tile" x="${(cx - w / 2).toFixed(1)}" y="${(y(i) - t / 2).toFixed(1)}" width="${w.toFixed(1)}" height="${t.toFixed(1)}" rx="${small ? 2.5 : 4}" fill="${Kit.quality(cell[0])}"/>`;
			};
			// Split the route where the optimizer was off, and round its corners.
			const runs = [];
			route.forEach(([t, row], i) => {
				if (row < 0) return;
				const end = route[i + 1]?.[0] ?? now, joined = i && route[i - 1][1] >= 0;
				if (!joined) runs.push([]);
				const run = runs[runs.length - 1], left = joined ? Math.max(x(t), run[run.length - 1][0]) : x(t);
				if (joined) run[run.length - 1][0] = left;
				// A trial lasts minutes; keep it wide enough to be seen going there and back.
				run.push([left, y(row)], [Math.max(x(end), left + (i + 1 < route.length ? small ? 9 : 5 : 0)), y(row)]);
			});
			const line = pts => pts.map((p, i) => {
				if (!i) return 'M' + p[0].toFixed(1) + ' ' + p[1].toFixed(1);
				const a = pts[i - 1], n = pts[i + 1];
				if (!n) return 'L' + p[0].toFixed(1) + ' ' + p[1].toFixed(1);
				const r = Math.min(7, Math.hypot(p[0] - a[0], p[1] - a[1]) / 2, Math.hypot(n[0] - p[0], n[1] - p[1]) / 2);
				const to = v => { const d = Math.hypot(v[0] - p[0], v[1] - p[1]) || 1; return [p[0] + (v[0] - p[0]) * r / d, p[1] + (v[1] - p[1]) * r / d].map(k => k.toFixed(1)).join(' '); };
				return 'L' + to(a) + 'Q' + p.map(k => k.toFixed(1)).join(' ') + ' ' + to(n);
			}).join('');
			const here = rows.findIndex(row => row.current), goal = today && upcoming() ? at(upcoming()) : -1, turn = Math.min(23.8, now + (small ? .9 : .5));
			const next = goal >= 0 && here >= 0 && goal !== here ? line([[x(now), y(here)], [x(turn), y(here)], [x(turn), y(goal)], [x(24) - 3, y(goal)]]) : '';
			let last = -Infinity;
			const labels = events.map(([cx, text, half]) => {
				const mid = Kit.clamp(cx, half, W - half);
				if (mid - half < last + 8) return html`<path class="note-tick" d="M${cx} ${height - 24}v5"/>`;
				last = mid + half;
				return html`<path class="note-tick" d="M${cx} ${height - 24}v5"/><text class="axis" x="${mid}" y="${height - 5}" text-anchor="middle">${text}</text>`;
			});
			const flag = Kit.clamp(x(now), 24, W - 24);
			return Kit.svg(W, height, html`${hours.map(h => html`<text class="axis" x="${x(h) + cw / 2}" y="17" text-anchor="middle">${h}${small ? '' : ':00'}</text>`)}${R ? html`<text class="axis" x="${W}" y="17" text-anchor="end">本时段</text>` : ''}
				${rows.map((row, i) => html`<text class="lane-name" x="0" y="${y(i) - (small ? 1 : 3)}">${name(row.label)}</text><text class="lane-sub" x="0" y="${y(i) + 14}">${laneSub(row, small)}</text>${R ? html`<text class="lane-q" x="${W}" y="${y(i) + 5}">${row[set][Math.floor(now)]?.[0] ?? '—'}</text>` : ''}${row[set].map((cell, h) => tile(cell, h, i))}`)}
				${next ? html`<path class="route-halo" d="${next}"/><path class="route route-next" d="${next}"/>` : ''}${runs.map(run => html`<path class="route-halo" d="${line(run)}"/><path class="route" d="${line(run)}"/>`)}${labels}
				${today ? html`<line class="needle" x1="${x(now)}" x2="${x(now)}" y1="22" y2="${height - 6 - notes}"/><rect class="needle-flag" x="${flag - 24}" y="2" width="48" height="21" rx="6"/><text class="needle-flag-text" x="${flag}" y="17">${C.hm(new Date(2000, 0, 1, 0, Math.floor(now * 60)))}</text>${here >= 0 ? html`<circle class="needle-dot" cx="${x(now)}" cy="${y(here)}" r="7.5"/>` : ''}` : ''}`,
				rows.length + ' 个选项在' + (set === 'wd' ? '工作日' : '周末') + '各时段的历史质量' + (today && here >= 0 ? '，现在用的是 ' + name(rows[here].label) : ''));
		}
		lanesPlot.addEventListener('pointermove', event => {
			const lanes = facts.lanes, box = lanesPlot.getBoundingClientRect(), small = box.width < 640, L = small ? 78 : 142;
			const h = Math.floor((event.clientX - box.left - L) / ((box.width - L - (small ? 0 : 58)) / 24)), row = lanes?.cells[Math.floor((event.clientY - box.top - 34) / (small ? 34 : 46))];
			if (!row || h < 0 || h > 23) return Kit.tip();
			const cell = row[day || lanes.day][h];
			Kit.tip(event, html`<b>${name(row.label)}</b>${row.label === '自动选网' ? '' : html`${row.label}<br>`}${h}:00–${h + 1}:00，${cell ? '平均 ' + cell[0] + ' 分，见过 ' + (cell[1] < 1 ? '不到 1' : Math.round(cell[1])) + ' 小时' : '还没有样本'}`);
		});
		lanesPlot.addEventListener('pointerleave', () => Kit.tip());
		days.addEventListener('choose', event => { day = event.detail.value === facts.lanes?.day ? '' : event.detail.value; showRun(); });

		/* ---------- ridges: the area past the gate is the confidence ---------- */
		function ridgeRows() {
			return (analysis()?.candidates || []).filter(row => !row.current && row.p_better != null && row.expected != null).sort((a, b) => b.p_better - a.p_better).slice(0, 4);
		}
		function drawRidges(W) {
			const a = analysis(), list = ridgeRows();
			if (!list.length || a.gate == null) return '';
			const small = W < 520, L = small ? 114 : 136, R = 72, H = 62, top = 30, hi = Math.max(100, a.gate + 4), lo = Math.max(0, Math.min(20, Math.floor(a.q_now / 10) * 10 - 10));
			const x = v => L + Kit.clamp((v - lo) / (hi - lo), 0, 1) * (W - L - R), base = i => top + (i + 1) * H - 10, bottom = base(list.length - 1), gate = x(a.gate), now = x(a.q_now);
			const curve = (row, i) => {
				const sd = Math.max(1, row.spread), high = 40 * Math.min(1, 7 / sd), up = v => base(i) - high * Math.exp(-.5 * ((v - row.expected) / sd) ** 2);
				const area = (from, to) => { let d = 'M' + x(from).toFixed(1) + ' ' + base(i); for (let v = from; v < to; v += .5) d += 'L' + x(v).toFixed(1) + ' ' + up(v).toFixed(1); return d + 'L' + x(to).toFixed(1) + ' ' + up(to).toFixed(1) + 'V' + base(i) + 'Z'; };
				const p = Math.round(100 * row.p_better), seen = row.history_q != null ? '，历史 ' + fixed(row.history_q) : '';
				return html`<line class="ridge-line" x1="${L}" x2="${W - R}" y1="${base(i)}" y2="${base(i)}"/><path d="${area(lo, Math.min(hi, a.gate))}" fill="var(--cu-q1)"/><path d="${area(Math.min(hi, a.gate), hi)}" fill="var(--cu-q5)"/>
					<text class="lane-name" x="0" y="${base(i) - 18}">${name(row.label)}</text><text class="lane-sub" x="0" y="${base(i) - 1}">预测 ${fixed(row.expected)} 分${small ? '' : seen}</text><text class="pct${p < 50 ? ' weak' : ''}" x="${W}" y="${base(i) - 3}">${p}%</text>`;
			};
			return Kit.svg(W, bottom + 24, html`${list.map(curve)}<line class="gate-line" x1="${gate}" x2="${gate}" y1="22" y2="${bottom}"/><text class="gate-label" x="${gate + 6}" y="16">门槛 ${fixed(a.gate)}</text>
				<line class="needle" x1="${now}" x2="${now}" y1="22" y2="${bottom}"/><text class="now-label" x="${now + 2}" y="16" text-anchor="end">现在 ${fixed(a.q_now)}</text>${gate + 66 < W - 76 ? html`<text class="axis" x="${W}" y="16" text-anchor="end">更好的把握</text>` : ''}
				${[0,20,40,60,80,100].filter(v => v >= lo).map(v => html`<text class="axis" x="${x(v)}" y="${bottom + 19}" text-anchor="middle">${v}</text>`)}`, list.map(row => name(row.label) + ' 有 ' + Math.round(100 * row.p_better) + '% 的把握超过 ' + fixed(a.gate) + ' 分门槛').join('，'));
		}

		/* ---------- reasoning ---------- */
		function showWhy() {
			const a = analysis(), k = {...(a?.kpi || {}), ...(st.kpi || {})}, m = facts.model || {}, explore = m.explore || {};
			const fact = (label, value, unit) => html`<div><dt>${label}</dt><dd>${value ?? '—'} <small>${value == null ? '' : unit}</small></dd></div>`;
			const targets = Object.entries(k.targets || {}), rows = a?.candidates || [];
			Kit.paint($('[data-facts]', root), html`<div class="sec-title"><h2>最近 15 分钟的测量</h2><small class="muted">${k.n ? k.n + ' 个样本' : ''}</small></div>
				<dl class="facts">${fact('链路质量', k.q == null ? null : fixed(k.q), '')}${fact('延迟 p50', k.rtt50 == null ? null : fixed(k.rtt50), 'ms')}${fact('延迟 p95', k.rtt95 == null ? null : fixed(k.rtt95), 'ms')}${fact('丢包', k.loss, '%')}${fact('掉线', k.drops, '次')}${fact('下载', k.dl, 'Mbps')}${fact('RSRP', k.rsrp == null ? null : C.minus(k.rsrp), 'dBm')}${fact('SINR', k.sinr == null ? null : C.minus(k.sinr), 'dB')}</dl>
				${targets.length ? html`<details class="more" data-keep="ping" style="margin-top:14px"><summary>Ping 明细</summary>${Kit.facts([['原始丢包', k.raw_loss + '%'], ...targets.map(([ip, [sent, got]]) => [ip, '收到 ' + got + ' / ' + sent + ' 包'])])}<p class="muted" style="margin-top:8px;font-size:13px">只有一个目标丢包、其他都正常时，算那个目标的问题，不影响评分。</p></details>` : ''}
				${rows.length ? html`<details class="more" data-keep="cells" style="margin-top:14px"><summary>每个候选的数字</summary><table class="daytable"><thead><tr><th>小区</th><th>模型预测</th><th>本时段历史</th><th>断网</th></tr></thead><tbody>${rows.map(row => html`<tr><td>${name(row.label)}${row.current ? '，正在用' : ''}</td><td>${fixed(row.predicted_q)} ± ${fixed(row.predicted_sd)}</td><td>${row.history_q == null ? '—' : fixed(row.history_q) + ' 分，' + row.history_hours + ' 小时'}</td><td>${row.outages ?? '—'}</td></tr>`)}</tbody></table></details>` : ''}`);

			const both = (features, name) => features.filter(f => f.name.startsWith(name)).reduce((n, f) => Math.hypot(n, f.weight), 0);
			const raw = m.features || [], features = raw.filter(f => f.name !== '偏置' && !f.name.startsWith('时段')).map(f => [f.name, f.weight]);
			if (raw.some(f => f.name.startsWith('时段'))) features.push(['时段', both(raw, '时段'), true]);
			features.sort((x, y) => Math.abs(y[1]) - Math.abs(x[1]));
			const peak = Math.max(1e-6, ...features.map(([, w]) => Math.abs(w)));
			Kit.paint($('[data-model]', root), html`<div class="sec-title"><h2>模型看重什么</h2><small class="muted">${m.samples ?? 0} 个样本</small></div>
				${m.samples ? html`<ul class="weights">${features.map(([label, w, either]) => { const size = Math.abs(w) / peak * 48; return html`<li><span>${label}</span><div class="bar"><i style="${either ? `left:${50 - size}%;width:${2 * size}%;background:var(--cu-q2)` : `width:${size}%;` + (w > 0 ? 'left:50%;background:var(--cu-q5)' : 'right:50%;background:var(--cu-up)')}"></i></div><output>${either ? '±' : w > 0 ? '+' : w < 0 ? '−' : ''}${Math.abs(w).toFixed(2)}</output></li>`; })}</ul>
				<p class="muted" style="margin-top:14px;font-size:13px">向右抬高预测分，向左拉低，时段两边都可能。模型只在路由器上运行，${explore.today ? '今天的 ' + explore.budget + ' 次探索已经用完' : '每天最多主动试 ' + (explore.budget || 1) + ' 次没把握的小区'}。</p>` : html`<p class="muted" style="margin-top:12px">还没有样本。开始学习后，这里会显示每个因素的影响。</p>`}`);
			Kit.paint($('[data-log]', root), records(log));

			const list = facts.exchanges || [], policy = st.policy || {}, cloud = st.cloud || {};
			Kit.paint($('[data-cloud]', root), html`<div class="sec-title"><h2>和云端的往来</h2><small class="muted">只发送小区代号和统计数字</small></div>
				<p class="muted" style="margin-top:8px">${s.cloud_enabled ? [policy.source === 'cloud' ? '正在用云端策略，到 ' + C.when(policy.expires) + (policy.explain ? '：' + policy.explain : '') : '正在用本地规则', cloud.note, '最近一天调用 ' + (cloud.calls_today || 0) + ' 次'].filter(Boolean).join('。') + '。' : html`云端决策没有打开，全部用本地规则。<a href="${link}#settings" data-do="tab" data-tab="settings">去设置</a>`}</p>
				${list.length ? html`<table class="ex"><thead><tr><th>时间</th><th>内容</th><th>结果</th><th>用量</th><th class="r"><span class="sr">操作</span></th></tr></thead><tbody>${list.map(x => html`<tr><td class="muted">${C.when(x.t)}</td><td><b>${exchanges[x.kind] || x.kind}</b><br><span class="muted">${triggers[x.trigger] || x.trigger || ''}</span></td>
					<td${x.ok ? '' : html` style="color:var(--cu-danger)"`}>${x.ok ? '成功' + (x.latency_ms != null ? '，' + (x.latency_ms / 1000).toFixed(1) + ' 秒' : '') : '失败，' + (x.error || '没有说明原因')}</td><td class="muted">${x.usage ? '输入 ' + (x.usage.input ?? 0) + '，输出 ' + (x.usage.output ?? 0) : '—'}</td><td class="r"><button type="button" class="btn quiet" data-do="trace" data-key="${x.t}/${x.kind}" data-keep="x${x.t}${x.kind}">看原文</button></td></tr>`)}</tbody></table>` : ''}`);
		}
		function trace(button) {
			const x = (facts.exchanges || []).find(row => row.t + '/' + row.kind === button.dataset.key);
			if (!x) return;
			const leaked = x.request != null && IDENTIFIER.test(pretty(x.request)), parts = [['发送的数据', x.request], ['返回的数据', x.response], ['模型原文', x.raw_text]].filter(([, value]) => value != null);
			Kit.sheet({title:(exchanges[x.kind] || '请求') + '，' + C.when(x.t), ok:'好了', cancel:'', readonly:true,
				body:html`${x.error ? html`<p style="color:var(--cu-danger)">${x.error}</p>` : ''}${x.request != null ? html`<p${leaked ? html` style="color:var(--cu-danger)"` : ''}>${leaked ? '发现疑似卡号或 IMEI 的长数字，检查一下发送内容。' : '检查过，发送内容里没有卡号、IMSI 或 IMEI 形式的数字。小区用的是代号。'}</p>` : ''}
				${parts.map(([title, value], i) => html`<div class="field raw"><span>${title} <button type="button" class="btn quiet" data-copy="${i}">复制</button></span><pre tabindex="0">${pretty(value)}</pre></div>`)}`,
				mount(node) { for (const b of $$('[data-copy]', node)) b.onclick = () => Kit.run(b, async () => { await Kit.copy(pretty(parts[b.dataset.copy][1])); b.textContent = '已复制'; }); }});
		}

		/* ---------- Wi-Fi: the lower the hump, the quieter the channel ---------- */
		const wifi = () => facts.wifi || {};
		function wifiRows(r) {
			const rows = (r.candidates || []).slice(), here = r.current;
			if (here && !rows.some(row => row.channel === here.channel)) rows.push(here);
			const usable = rows.filter(row => !row.current && row.verified !== false && (!row.dfs || wifi().allow_dfs)), best = usable.reduce((a, b) => !a || b.score < a.score ? b : a, null);
			return {here, best:best && here && best.score < here.score ? best : null, rows:rows.sort((a, b) => a.channel - b.channel)};
		}
		function wifiTitle(r) {
			const band = r.band === '2g' ? '2.4\u00a0GHz ' : '5\u00a0GHz ', text = r.decision?.text || '', {here, best} = wifiRows(r), to = /(?:倾向信道|DFS 信道|信道 \d+ 干扰分.*信道) (\d+)/.exec(text)?.[1];
			if (r.error) return band + '没有扫描成功';
			if (/保持信道/.test(text) || !to || !here) return band + (here ? '信道\u00a0' + here.channel + ' 够用，不用换' : '还没有结果');
			const goal = r.candidates.find(row => row.channel === Number(to)) || best, less = goal && here.score > 0 ? '，干扰少 ' + Math.round(100 * (1 - goal.score / here.score)) + '%' : '';
			const later = /距上次调整不足/.test(text) ? '，满 6 小时后再换' : /今日已调整/.test(text) ? '，明天再换' : /更干净/.test(text) ? '，没有设备连着时再换' : '';
			return later ? band + '信道\u00a0' + to + ' 更空' + later : band + (/^已切换|^正在切换/.test(text) ? '已换到信道\u00a0' : '建议换到信道\u00a0') + to + less;
		}
		function wifiNote(r) {
			const text = r.decision?.text || '', last = r.last_change;
			return [r.error, r.region_note, r.region_note ? '' : r.dfs_note, /DFS 信道 \d+ 更干净/.test(text) ? '换到 DFS 信道要做雷达检测，会断线约 1 分钟' : '', /失败/.test(text) ? text : '',
				last ? '上次 ' + C.when(last.t) + ' 从 ' + last.previous + ' 换到 ' + last.channel + (last.result === 'reverted' ? '，没有生效' : '') : '', r.dfs_off_until ? 'DFS 切换没成功，' + C.when(r.dfs_off_until) + ' 前不再用' : ''].filter(Boolean).join('。');
		}
		function showWifi() {
			const w = wifi(), list = w.radios || [], enabled = $('[data-wifi="enabled"]', root), dfs = $('[data-wifi="dfs"]', root), region = $('[data-region]', root);
			if (!dirtyWifi) { enabled.checked = !!(s.wifi_enabled ?? w.enabled); dfs.checked = !!(s.wifi_allow_dfs ?? w.allow_dfs); }
			const codes = [...new Set(list.map(r => r.country).filter(Boolean))], code = codes.length === 1 ? codes[0] : '';
			if (Kit.paint(region, Kit.options([...(code && regions.some(([c]) => c === code) ? [] : [[code, code || '没有设置']]), ...regions], code))) region.dataset.saved = code;
			$('[data-do="scan"]', root).disabled = !Kit.writable() || !enabled.checked || !!w.scanning;
			$('[data-do="scan"]', root).textContent = w.scanning ? '扫描中…' : '立即扫描';
			const box = $('[data-bands]', root), shown = enabled.checked ? list : [];
			box.classList.toggle('cu-gone', false);
			Kit.paint(box, shown.length ? shown.map(r => html`<section class="panel band"><div class="band-head"><h2>${wifiTitle(r)}</h2><span class="muted">${['现在信道 ' + (r.channel ?? '—') + (r.width && r.band !== '2g' ? '，' + r.width + ' MHz' : ''), r.clients != null ? r.clients + ' 台设备' : '', r.neighbors != null ? r.neighbors + ' 个邻居' : ''].filter(Boolean).join(' · ')}</span></div><div data-draw data-radio="${r.radio}" data-scan="${r.last_scan}"></div>${wifiNote(r) ? html`<p class="muted" style="margin-top:8px;font-size:13px">${wifiNote(r)}</p>` : ''}</section>`) :
				html`<section class="say">${Kit.say(!enabled.checked ? '没有打开，Wi‑Fi 信道保持不变' : w.scanning ? '正在扫描附近的 Wi‑Fi' : '还没有扫描过', !enabled.checked ? '打开后每 30 分钟看一次附近的 Wi‑Fi。自动模式下，有明显更空的信道会自己换，设备不掉线；其他模式只给建议。' : '大约半分钟出结果。')}</section>`);
			for (const plot of $$('[data-radio]', box)) if (!plot.redraw) Kit.chart(plot, W => drawWifi(W, (wifi().radios || []).find(r => r.radio === plot.dataset.radio))); else plot.redraw();
			const scanned = Math.max(0, ...shown.map(r => r.last_scan || 0));
			$('[data-wifi-note]', root).textContent = scanned ? '干扰分越低越空。' + C.when(scanned) + ' 扫描，每 30 分钟一次。每个频段 6 小时最多换一次。' : '';
			Kit.paint($('[data-wifi-mode]', root), !enabled.checked ? '' : s.mode === 'auto' ? '有明显更空的信道会自己换。' : html`现在只给建议，不会自己换。上面改成“自动”后会自己换，蜂窝也会一起自动换小区；只想换 Wi‑Fi，去<a href="${C.url('network/wireless')}">无线设置</a>手动改。`);
		}
		function drawWifi(W, r) {
			if (!r) return '';
			const {rows, best} = wifiRows(r), five = r.band !== '2g', H = 158, base = 132, top = Math.max(1, ...rows.map(row => row.score));
			if (!rows.length) return '';
			let lo = -1.2, hi = 13.2;
			const slots = rows.map(row => ({...row, from:row.channel - 2, to:row.channel + 2}));
			if (five) {
				// Channel blocks in order, with a gap where the spectrum has one.
				let edge = 0, before = null;
				for (const slot of slots) {
					const list = slot.channels || [slot.channel];
					if (before != null && list[0] - before > 4) edge += .3;
					slot.from = edge;
					slot.to = edge += 1;
					before = list[list.length - 1];
				}
				lo = 0;
				hi = edge;
			}
			const x = v => (v - lo) / (hi - lo) * W, tight = slots.length && x(slots[0].to) - x(slots[0].from) < 74;
			return Kit.svg(W, H, html`<line x1="0" x2="${W}" y1="${base}" y2="${base}" stroke="var(--cu-hairline)"/>${five ? '' : Array.from({length:13}, (_, i) => html`<text class="axis" x="${x(i + 1)}" y="${base + 20}" text-anchor="middle">${i + 1}</text>`)}
				${slots.map(b => {
					const h = 10 + b.score / top * 78, l = x(b.from) + 2, right = x(b.to) - 2, k = (right - l) / 7, mid = (l + right) / 2, pick = best && b.channel === best.channel, unseen = b.verified === false, list = b.channels || [b.channel];
					const word = b.current ? '现在' : pick ? '建议' : b.dfs ? 'DFS' : '', value = unseen ? '没扫到' : b.score.toFixed(1), strong = b.current || pick;
					return html`<path d="M${l} ${base}C${l + k * .7} ${base} ${l + k * .3} ${base - h} ${l + k} ${base - h}H${right - k}C${right - k * .3} ${base - h} ${right - k * .7} ${base} ${right} ${base}Z" fill="${pick ? 'var(--cu-q5)' : b.current ? 'var(--cu-q3)' : 'var(--cu-q1)'}"${b.dfs && !strong ? html` opacity=".55"` : ''}/>
						<text x="${mid}" y="${base - h - 11}" text-anchor="middle" fill="var(--cu-text)" font-size="${tight ? 12 : 13.5}" font-weight="${strong ? 650 : 400}">${tight ? '' : word ? word + ' ' : ''}${value}</text>${tight && word ? html`<text class="axis" x="${mid}" y="${base - h - 26}" text-anchor="middle">${word}</text>` : ''}
						${five ? html`<text class="axis" x="${mid}" y="${base + 20}" text-anchor="middle">${list.length > 1 && !tight ? list[0] + '–' + list[list.length - 1] : list[0]}</text>` : ''}${b.current ? html`<line class="needle" x1="${mid}" x2="${mid}" y1="${base - h - 4}" y2="${base + 5}" stroke-width="3"/>` : ''}`;
				})}`, (five ? '5 GHz' : '2.4 GHz') + ' 各信道的干扰分，' + rows.map(row => '信道 ' + row.channel + ' ' + row.score).join('，'));
		}
		for (const node of $$('[data-wifi]', root)) node.addEventListener('change', () => {
			dirtyWifi = true;
			Kit.run(node, async () => {
				if (!loaded) throw new Error(C.unread);
				edits++;
				const reply = await C.call('saveWifi', $('[data-wifi="enabled"]', root).checked, $('[data-wifi="dfs"]', root).checked);
				s = {...s, ...reply.settings};
				facts.wifi = {...wifi(), enabled:s.wifi_enabled, allow_dfs:s.wifi_allow_dfs};
				Kit.toast('已保存');
			}).finally(() => { edits++; dirtyWifi = false; showWifi(); });
		});
		$('[data-region]', root).addEventListener('change', event => {
			const node = event.target, code = node.value, label = regions.find(([c]) => c === code)?.[1];
			if (!label) return;
			Kit.ask('把无线地区改成' + label + '？', '无线会重启，信道改回自动，连着的设备会断开几秒。地区要和实际所在地一致。', '改地区', false, async () => {
				await C.call('optCommand', 'wifi_country', code);
				node.dataset.saved = code;
				Kit.toast('已改成' + label + '，无线恢复后重新扫描');
			}).then(done => { if (!done) node.value = node.dataset.saved || ''; });
		});
		async function scan() {
			await C.call('optCommand', 'wifi_scan', '');
			facts.wifi = {...wifi(), scanning:Math.floor(Date.now() / 1000)};
			Kit.toast('开始扫描，约半分钟出结果');
			window.setTimeout(showWifi);
		}
		async function diagnose() {
			const {text} = await C.call('optCommand', 'diagnose', '');
			Kit.sheet({title:'诊断信息', ok:'复制', cancel:'关闭', readonly:true, body:html`<p>不含密码，MAC 地址已隐去。</p><div class="field raw"><pre tabindex="0">${text || '没有内容'}</pre></div>`,
				async onOk() { await Kit.copy(text || ''); Kit.toast('已复制'); }});
		}

		/* ---------- settings ---------- */
		function settingsForm() {
			const unit = (name, suffix, width) => html`<span class="with-unit"><input data-w data-f="${name}" inputmode="numeric"${width ? html` style="width:${width}px"` : ''}>${suffix}</span>`;
			return html`<section class="set"><div><h2>切换节奏</h2></div><div class="fields">${Kit.field('每隔多久判断', unit('decision', '分钟'))}${Kit.field('换过之后至少停留', unit('dwell', '分钟'))}${Kit.field('要好多少才换', unit('gain', '%'))}
				<div class="field"><span>勿扰时段（选填）</span><span class="with-unit"><input data-w data-f="quiet0" inputmode="numeric" placeholder="23" maxlength="2" aria-label="勿扰开始，几点">到<input data-w data-f="quiet1" inputmode="numeric" placeholder="07" maxlength="2" aria-label="勿扰结束，几点">点</span><small>这段时间不主动切换</small></div></div></section>
				<section class="set"><div><h2>主动测速</h2><p>空闲时下载一小段，单次最多 3 秒。会消耗流量。</p></div><div class="fields">${Kit.field('下载地址（选填）', html`<input data-w data-f="speed" type="url" autocapitalize="off" spellcheck="false" placeholder="https://…/100MB.bin">`, null, true)}${Kit.field('每天最多用', unit('megabytes', 'MiB'))}</div></section>
				<section class="set"><div><h2>云端决策</h2><p>让大模型按历史统计给出分时段策略。连不上时用本地规则。只发送小区代号和统计数字，不含卡号、IMEI 和短信。</p></div><div class="fields">
				${Kit.check('启用', false, html`data-f="cloud"`)}<div class="full" data-cloud-only>${Kit.seg('接入方式', [['direct','直连模型'],['relay','自建中转']], 'direct', html`data-route`)}</div>
				<div class="fields full" data-direct>${Kit.field('提供商', html`<select data-w data-f="preset" style="width:200px">${Kit.options([['','选择提供商'], ...presets.map(([v, t]) => [v, t])], '')}</select>`)}
				<div class="field"><span id="c8-model">模型</span><span class="with-unit"><input data-w data-f="model" aria-labelledby="c8-model" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="模型名称" style="width:240px;max-width:100%;text-align:left"><button type="button" class="btn quiet" data-w data-do="models">看有哪些</button></span><select data-w data-f="picker" aria-label="可用的模型" hidden></select></div>
				<label class="field full"><span>API 密钥</span><input data-w data-f="key" type="password" style="width:100%;max-width:420px" autocomplete="new-password" spellcheck="false"><small>只写入路由器，页面读不回来</small></label>
				<div class="full"><button type="button" class="btn" data-w data-do="test">测试连接</button> <small class="muted">用现在填的内容问一次，会用掉少量 token</small><div data-tested role="status"></div></div>
				<details class="more full" data-more><summary>接口地址与高级选项</summary><div class="fields" style="padding-top:14px">${Kit.field('接口地址', html`<input data-w data-f="base" type="url" autocapitalize="off" spellcheck="false" placeholder="https://…/v1">`, null, true)}${Kit.field('接口协议', html`<select data-w data-f="protocol">${Kit.options(protocols)}</select>`)}
				${Kit.field('JSON 格式', html`<select data-w data-f="json">${Kit.options(jsonModes)}</select>`)}${Kit.field('推理强度', html`<select data-w data-f="effort">${Kit.options(efforts)}</select>`)}<div class="full" data-has-key>${Kit.check('保存时清除已存的密钥', false, html`data-f="dropKey"`)}</div></div></details></div>
				<div class="fields full" data-relay>${Kit.field('中转地址', html`<input data-w data-f="relay" type="url" autocapitalize="off" spellcheck="false" placeholder="https://relay.example.com">`, '由中转服务调用模型，路由器上不存模型密钥', true)}${Kit.field('中转令牌', html`<input data-w data-f="token" type="password" style="width:100%;max-width:420px" autocomplete="new-password">`, null, true)}<div class="full" data-has-token>${Kit.check('保存时清除已存的令牌', false, html`data-f="dropToken"`)}</div></div></div></section>${Kit.savebar}`;
		}
		const panel = $('[data-page="settings"]', root), f = key => $('[data-f="' + key + '"]', panel), route = $('[data-route]', panel);
		const form = Kit.track(panel, () => [...$$('[data-f]:not([data-f="picker"])', panel).map(n => n.type === 'checkbox' ? n.checked : n.value.trim()), Kit.chosen(route)]);
		function layout() {
			const on = f('cloud').checked, direct = Kit.chosen(route) === 'direct';
			$('[data-cloud-only]', panel).hidden = !on;
			$('[data-direct]', panel).hidden = !on || !direct;
			$('[data-relay]', panel).hidden = !on || direct;
			$('[data-has-key]', panel).hidden = !s.provider_api_key_configured;
			$('[data-has-token]', panel).hidden = !s.cloud_token_configured;
			f('key').placeholder = s.provider_api_key_configured ? '已保存，留空则保留' : '';
			f('token').placeholder = s.cloud_token_configured ? '已保存，留空则保留' : '';
		}
		function detect() { const url = normal(f('base').value); f('preset').value = presets.find(([, , , u]) => u && normal(u) === url)?.[0] || (url ? 'custom' : ''); }
		function fill() {
			const quiet = (s.quiet_hours || '-').split('-');
			for (const [key, value] of Object.entries({decision:s.decision_minutes ?? 5, dwell:s.min_dwell_minutes ?? 45, gain:s.gain_percent ?? 15, quiet0:quiet[0], quiet1:quiet[1], speed:s.speedtest_url || '', megabytes:s.speedtest_daily_mb ?? 300,
				model:s.provider_model || '', base:s.provider_base_url || '', protocol:s.provider_protocol || protocols[0][0], json:s.provider_json_mode || 'prompt', effort:s.provider_effort || '', relay:s.cloud_url || '', key:'', token:''})) f(key).value = value;
			f('cloud').checked = !!s.cloud_enabled;
			f('dropKey').checked = f('dropToken').checked = false;
			f('picker').hidden = true;
			Kit.choose(route, s.cloud_mode === 'relay' ? 'relay' : 'direct');
			detect();
			if (f('preset').value === 'custom') $('[data-more]', panel).open = true;
			layout();
			form.reset();
		}
		for (const type of ['change','choose']) panel.addEventListener(type, layout);
		f('base').addEventListener('input', detect);
		f('preset').addEventListener('change', () => {
			const [, , protocol, base] = presets.find(([v]) => v === f('preset').value) || [];
			if (protocol == null) return;
			f('protocol').value = protocol;
			f('base').value = base;
			f('picker').hidden = true;
			if (!base) { $('[data-more]', panel).open = true; f('base').focus(); }
			form.show();
		});
		f('picker').addEventListener('change', () => { if (f('picker').value) { f('model').value = f('picker').value; form.show(); } });
		function endpoint() {
			const url = f('base').value.trim();
			if (!/^https?:\/\/[^\s/]+/.test(url)) { $('[data-more]', panel).open = true; throw new Error('先选提供商，或者填接口地址'); }
			return url;
		}
		// A saved key must never be replayed to a different host than the one it was saved for.
		function keyFor(url, saving) {
			const typed = f('key').value.trim();
			if (saving && f('dropKey').checked) return '';
			if (typed || !s.provider_api_key_configured) return typed;
			if (origin(url) !== origin(s.provider_base_url)) throw new Error('接口换了服务，要重新填 API 密钥。原来的密钥不会发到新地址');
			return '';
		}
		function modelName() {
			const text = f('model').value.trim();
			if (!text) throw new Error('先填模型名称');
			return text;
		}
		async function models() {
			const url = endpoint(), reply = await C.call('optModels', f('protocol').value, url, keyFor(url)), list = (reply.models || []).filter(m => m?.id);
			if (!list.length) throw new Error('这个服务没有返回模型列表，直接填名称就行');
			Kit.paint(f('picker'), Kit.options([['', '共 ' + list.length + ' 个' + (reply.truncated ? '，只列出前面一部分' : '')], ...list.map(m => [m.id, m.name && m.name !== m.id ? m.name + '（' + m.id + '）' : m.id])], f('model').value.trim()));
			f('picker').hidden = false;
		}
		async function test() {
			const url = endpoint(), box = $('[data-tested]', panel);
			Kit.paint(box, '');
			const reply = await C.call('optTestModel', f('protocol').value, url, modelName(), keyFor(url), f('json').value, f('effort').value);
			const slots = (reply.policy?.slots || []).map(slot => slot.hours + ' ' + (slot.prefer || []).map(v => v === 'unlock' ? '自动选网' : v).join(' > ')).join('；');
			Kit.paint(box, html`<p style="margin-top:12px"><span class="ok-dot">${Kit.icons.check}连接成功${reply.latency_ms != null ? '，用了 ' + (reply.latency_ms / 1000).toFixed(1) + ' 秒' : ''}</span></p><p class="muted" style="margin-top:4px">样例回答：${reply.policy?.explain || '没有给出说明'}${slots ? '（' + slots + '）' : ''}</p>`);
		}
		// saveOptimizer always takes the whole set; blank secrets keep what the router has.
		async function store(change = {}) {
			if (!loaded) throw new Error(C.unread);
			edits++;
			const v = {...s, ...change};
			return C.call('saveOptimizer', v.mode || 'off', v.decision_minutes ?? 5, v.min_dwell_minutes ?? 45, v.gain_percent ?? 15, v.quiet_hours || '', v.speedtest_url || '', v.speedtest_daily_mb ?? 300,
				!!v.cloud_enabled, v.cloud_mode || 'direct', v.cloud_url || '', change.token || '', !!change.dropToken, v.provider_protocol || protocols[0][0], v.provider_base_url || '', v.provider_model || '', change.key || '', !!change.dropKey, v.provider_json_mode || 'prompt', v.provider_effort || '')
				.then(reply => { s = {...s, ...reply.settings}; }).finally(() => { edits++; });
		}
		async function save() {
			const start = f('quiet0').value.trim(), end = f('quiet1').value.trim(), direct = Kit.chosen(route) === 'direct', cloud = f('cloud').checked;
			const change = {decision_minutes:Kit.number(f('decision'), '判断间隔', 1, 30), min_dwell_minutes:Kit.number(f('dwell'), '停留时间', 10, 720), gain_percent:Kit.number(f('gain'), '要好多少', 5, 100)};
			if (!start !== !end) throw new Error('勿扰时段的开始和结束都要填，或者都留空');
			change.quiet_hours = start ? hour(Kit.number(f('quiet0'), '勿扰开始', 0, 23)) + '-' + hour(Kit.number(f('quiet1'), '勿扰结束', 0, 24)) : '';
			if (start && Number(start) === Number(end)) throw new Error('勿扰开始和结束不能是同一个点');
			change.speedtest_url = f('speed').value.trim();
			if (change.speedtest_url && !/^https?:\/\/[^\s/]+\S*$/.test(change.speedtest_url)) throw new Error('下载地址要以 http:// 或 https:// 开头');
			change.speedtest_daily_mb = Kit.number(f('megabytes'), '每天测速流量', 0, 2048);
			Object.assign(change, {cloud_enabled:cloud, cloud_mode:direct ? 'direct' : 'relay', cloud_url:f('relay').value.trim(), token:f('token').value.trim(), dropToken:f('dropToken').checked, provider_protocol:f('protocol').value, provider_base_url:f('base').value.trim(),
				provider_model:f('model').value.trim(), provider_json_mode:f('json').value, provider_effort:f('effort').value, dropKey:f('dropKey').checked});
			if (cloud && !direct && !/^https:\/\/[^\s/]+/.test(change.cloud_url)) throw new Error('中转地址要以 https:// 开头');
			if (cloud && direct) { endpoint(); modelName(); }
			if (!change.token && !change.dropToken && s.cloud_token_configured && change.cloud_url && origin(change.cloud_url) !== origin(s.cloud_url)) throw new Error('中转换了地址，要重新填令牌。原来的令牌不会发到新地址');
			change.key = change.provider_base_url ? keyFor(change.provider_base_url, true) : f('key').value.trim();
			await store(change);
			fill();
			Kit.toast('已保存');
			refresh();
		}
		function undo() { fill(); }

		/* ---------- mode and commands ---------- */
		async function change(value) {
			await store({mode:value});
			Kit.toast(value === 'off' ? '已关闭，不再学习和切换' : value === 'auto' ? '已改成自动' : '已改成只建议，不会改动网络');
			await refresh();
		}
		async function setMode(value) {
			const before = s.mode || 'off';
			if (value !== 'auto') return Kit.run(null, () => change(value), error => { Kit.choose(mode, before); Kit.toast(Kit.message(error), true); });
			if (!await Kit.ask('改成自动？', '有更好的小区时会自己换过去，每次断网几十秒。换过去先试运行 15 分钟，变差就退回。', '改成自动', false, () => change('auto'))) Kit.choose(mode, before);
		}
		mode.addEventListener('choose', event => setMode(event.detail.value));
		function release() {
			const locked = st.config?.label && st.config.label !== '自动选网';
			Kit.ask(locked || st.trial ? '解除小区锁定，并暂停 24 小时？' : '暂停 24 小时？', (locked || st.trial ? '模组会重新选小区，可能断网几秒。' : '') + '暂停期间不会自动换小区，随时可以恢复。', locked || st.trial ? '解除并暂停' : '暂停', false, async () => {
				await C.call('optCommand', 'release', '');
				Kit.toast('已提交，几秒内生效');
				window.setTimeout(refresh, 6000);
			});
		}
		async function resume() {
			await C.call('optCommand', 'resume', '');
			Kit.toast('已恢复自动优化');
			window.setTimeout(refresh, 6000);
		}
		async function speed() { Kit.toast('下载 ' + (await C.call('optCommand', 'speedtest', '')).mbps + ' Mbps'); }

		function show() {
			const at = tab();
			for (const node of $$('[data-page]', root)) node.hidden = node.dataset.page !== at;
			for (const a of $$('.cu-tabs a', root)) if (a.dataset.tab === at) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
			Kit.choose(mode, s.mode || 'off');
			if (at === '') showRun(); else if (at === 'why') showWhy(); else if (at === 'wifi') showWifi();
		}
		async function refresh() {
			const before = edits, [a, b, c] = await Promise.all([C.read('optStatus'), C.read('optInsights'), C.read('extrasStatus')]);
			if (before !== edits) return;       // a save overtook this read
			data = a.error ? {...data, error:a.error} : a;
			if (!a.error) { s = a.settings || s; st = a.status || {}; log = a.log || []; }
			if (!loaded && a.settings) { loaded = true; fill(); }
			if (!b.error) facts = b;
			if (!c.error) extra = c;
			if (!$('dialog[open]', root)) show();
		}
		Kit.chart(lanesPlot, drawLanes);
		Kit.chart(ridgePlot, drawRidges);
		fill();
		show();
		window.addEventListener('hashchange', () => { if (root.isConnected) show(); });
		C.every(10, root, refresh);
		return root;
	}
}, C.nobuttons));
