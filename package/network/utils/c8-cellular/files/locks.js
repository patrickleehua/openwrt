'use strict';
'require view';
'require c8cell.dashboard as C';
'require cellular.ui-kit as Kit';

const html = Kit.html, $ = Kit.$, $$ = Kit.$$;
// Rough carrier frequency of each band, used to lay the bands out from low to high.
const mhz = {1:2100, 2:1900, 3:1800, 4:1700, 5:850, 7:2600, 8:900, 12:700, 13:700, 14:700, 17:700, 18:850, 19:850, 20:800, 25:1900, 26:850, 28:700, 29:700, 30:2300, 32:1500, 34:2000,
	38:2600, 39:1900, 40:2300, 41:2600, 42:3500, 43:3700, 46:5200, 48:3600, 66:1700, 70:1700, 71:600, 75:1500, 76:1500, 77:3700, 78:3500, 79:4900};
const rows = [['lte_band','LTE','B'],['nr5g_band','5G SA','n'],['nsa_nr5g_band','5G NSA','n']];
const modes = [['auto','自动'],['lte','仅 LTE'],['sa','5G SA'],['nsa','5G NSA']];
const names = {lte_band:'LTE 频段', nr5g_band:'5G SA 频段', nsa_nr5g_band:'5G NSA 频段', mode_pref:'网络模式', nr5g_disable_mode:'5G 模式', data_roaming:'数据漫游', lte:'4G 小区锁', nr:'5G 小区锁'};
const split = text => (text || '').split(':').filter(b => /^[1-9]\d{0,2}$/.test(b)).map(Number);
const keyOf = row => (C.isNR(row.technology) ? 'NR' : 'LTE') + ':' + row.channel + ':' + row.pci;
const pause = '智能优化会暂停 24 小时。';

return view.extend(Object.assign({
	load() {
		return Promise.all([C.read('status'), C.read('radioReadback'), C.read('scanStatus'), C.read('optStatus'), C.pollInterval(), Kit.styles()]);
	},
	render([status, radio, scan, opt, seconds]) {
		const auto = () => opt.settings?.mode === 'auto';
		const root = Kit.view(html`${Kit.head('网络锁定')}<section class="lock-state" data-state aria-live="polite"></section>
			<section class="panel spectrum" data-spectrum></section>
			<section style="margin-top:36px"><div class="sec-title"><h2>附近的小区</h2><span><button type="button" class="btn quiet" data-w data-do="search">扫描更多</button><button type="button" class="btn quiet" data-w data-do="manual">手动填写</button></span></div>
				<div data-scan role="status"></div><ul class="cell-list" data-cells></ul></section>
			<div class="save" data-save hidden><span></span><div><button type="button" class="btn quiet" data-do="undo">撤销</button><button type="button" class="btn primary" data-w data-do="apply">应用</button></div></div>`,
			{unlock, reset, search, manual() { manual(); }, undo() { stage(); }, apply, reload, band, lock(button) { lock(nearby().find(r => keyOf(r) === button.dataset.cell)); }});
		const spectrum = $('[data-spectrum]', root), bar = $('[data-save]', root);
		let staged = null, clean = null;

		/* ---------- what the modem holds ---------- */
		const locks = () => [...(radio.locks?.nr || []).map(c => ({...c, technology:'NR'})), ...(radio.locks?.lte || []).map(c => ({...c, technology:'LTE'}))];
		function modeNow() {
			const pref = radio.mode_pref, off = radio.nr5g_disable_mode;
			return pref == null ? '' : pref === 'LTE' ? 'lte' : pref === 'NR5G' ? 'sa' : off === '1' ? 'nsa' : off === '2' ? 'sa' : 'auto';
		}
		function held() {
			return {mode:modeNow(), roam:radio.data_roaming === '0', persist:!!radio.persistence?.some(Boolean),
				...Object.fromEntries(rows.map(([key]) => [key, split(radio[key]).sort((a, b) => a - b)]))};
		}
		function stage() {
			clean = held();
			staged = structuredClone(clean);
			paintSpectrum();
			changed();
		}
		function paintState() {
			if (radio.error) { Kit.paint($('[data-state]', root), html`<div><h2>暂时读不到模组的设置</h2><p>${radio.error}</p></div><div><button type="button" class="btn" data-do="reload">重新读取</button></div>`); return; }
			const list = locks(), known = Array.isArray(radio.locks?.lte) && Array.isArray(radio.locks?.nr), owner = opt.status?.config?.owner;
			const title = list.length ? '已锁定 ' + list.map(c => C.cellName(c.technology, c.channel, c.pci)).join('、') : known ? '没有锁定小区，由模组自己选' : '没有读到小区锁定';
			const by = list.length && owner === 'optimizer' ? '由智能优化设定。' : '';
			Kit.paint($('[data-state]', root), html`<div><h2>${title}</h2><p>${by}${auto() ? '在这里手动改动后，' + pause : list.length ? '小区信号变差或维护时会断网，记得回来解除。' : '信号稳定时不用锁。'}</p></div>
				<div>${list.length || !known ? html`<button type="button" class="btn" data-w data-do="unlock">只解除小区锁定</button>` : ''}<button type="button" class="btn quiet" data-w data-do="reset">频段和模式也恢复默认</button></div>`);
		}

		/* ---------- bands ---------- */
		function paintSpectrum() {
			if (radio.error) { spectrum.hidden = true; return; }
			spectrum.hidden = false;
			const offered = Object.fromEntries(rows.map(([key]) => [key, [...new Set([...split(radio.band_options?.[key]), ...split(radio[key])])]]));
			const columns = [];                       // [MHz, {row key: band}]
			for (const [key] of rows) for (const b of offered[key]) {
				const f = mhz[b] || 9999;
				const free = columns.find(c => c[0] === f && (c[1][key] == null || c[1][key] === b) && Object.values(c[1]).every(v => v === b)) || columns.find(c => c[0] === f && c[1][key] == null);
				if (free) free[1][key] = b; else columns.push([f, {[key]:b}]);
			}
			columns.sort((a, b) => a[0] - b[0]);
			const serving = C.servingSignal(status), live = serving.band && !status.stale ? [serving.technology === 'LTE' ? 'lte_band' : serving.technology === 'NR5G-NSA' ? 'nsa_nr5g_band' : 'nr5g_band', serving.band] : [];
			const unit = f => f === 9999 ? '其他' : f;
			Kit.paint(spectrum, html`<div class="spec-top"><h2 style="font-size:16px;font-weight:650">允许使用的频段</h2>${Kit.seg('网络模式', modes, staged.mode, html`data-mode`)}</div>
				${columns.length ? html`<div class="spec-scroll"><div class="spec-grid" style="--n:${columns.length};--m:${columns.length + 1}"><span class="f">MHz</span>${columns.map(([f], i) => html`<span class="f">${i && columns[i - 1][0] === f ? '' : unit(f)}</span>`)}
				${rows.map(([key, title, letter]) => html`<span class="rat">${title}</span>${columns.map(([f, bands]) => { const b = bands[key]; return b == null ? html`<span class="none"></span>` :
					html`<button type="button" class="chip${live[0] === key && live[1] === b ? ' live' : ''}" data-w data-do="band" data-row="${key}" data-band="${b}" data-keep="${key}-${b}" aria-pressed="${staged[key].includes(b) ? 'true' : 'false'}"${staged[key].includes(b) !== clean[key].includes(b) ? html` data-changed` : ''} aria-label="${title} ${letter}${b}，${unit(f)} MHz">${letter}${b}</button>`; })}`)}</div></div>
				<div class="spec-ends"><span>低频，穿墙好</span><span>高频，速度快</span></div>` : html`<p class="muted" style="margin-top:14px">没有读到频段列表</p>`}
				<div class="spec-foot">${radio.data_roaming != null ? html`<label class="switch"><input type="checkbox" data-w data-roam${staged.roam ? html` checked` : ''}>数据漫游</label>` : ''}${radio.persistence ? html`<label class="switch"><input type="checkbox" data-w data-persist${staged.persist ? html` checked` : ''}>重启后保留小区锁定</label>` : ''}</div>`);
		}
		function band(button) {
			const {row} = button.dataset, b = Number(button.dataset.band), list = staged[row];
			staged[row] = list.includes(b) ? list.filter(v => v !== b) : [...list, b].sort((x, y) => x - y);
			paintSpectrum();
			changed();
		}
		spectrum.addEventListener('choose', event => { staged.mode = event.detail.value; changed(); });
		spectrum.addEventListener('change', event => {
			if (event.target.matches('[data-roam]')) staged.roam = event.target.checked;
			if (event.target.matches('[data-persist]')) staged.persist = event.target.checked;
			changed();
		});
		function changed() {
			const words = [];
			if (staged.mode !== clean.mode) words.push('改成' + modes.find(([v]) => v === staged.mode)?.[1]);
			for (const [key, title, letter] of rows) {
				const more = staged[key].filter(b => !clean[key].includes(b)), less = clean[key].filter(b => !staged[key].includes(b)), list = v => title + ' ' + v.map(b => letter + b).join('、');
				if (more.length) words.push('允许 ' + list(more));
				if (less.length) words.push('停用 ' + list(less));
			}
			const cuts = words.length;
			if (staged.roam !== clean.roam) words.push((staged.roam ? '打开' : '关闭') + '数据漫游');
			if (staged.persist !== clean.persist) words.push(staged.persist ? '重启后保留锁定' : '重启后不保留锁定');
			bar.hidden = !words.length;
			$('span', bar).textContent = words.join('，') + (cuts ? '。会断网几秒' : '');
			if (!bar.hidden) {
				// Keep the control just used clear of the bar that slides in below it.
				const box = document.activeElement?.closest?.('.cu-chip')?.getBoundingClientRect();
				if (box && box.bottom > innerHeight - 130) document.activeElement.scrollIntoView({block:'center', behavior:Kit.calm() ? 'auto' : 'smooth'});
			}
		}
		const unconfirmed = list => list?.length ? '已下发，但模组没有确认：' + list.map(k => names[k] || k).join('、') : '';
		async function apply() {
			for (const [key, title] of rows) if (clean[key].length && !staged[key].length) throw new Error(title + ' 至少留一个频段');
			const lists = rows.map(([key]) => String(staged[key]) === String(clean[key]) ? '' : staged[key].join(':'));
			const mode = staged.mode === clean.mode ? '' : staged.mode, roam = staged.roam === clean.roam ? '' : staged.roam ? '1' : '0';
			let note = '';
			if (mode || roam || lists.some(Boolean)) {
				const reply = await C.call('radio', mode, roam, ...lists);
				if (reply.radio && Object.keys(reply.radio).length) radio = reply.radio;
				note = unconfirmed(reply.unverified);
			}
			if (staged.persist !== clean.persist && !(await C.call('setCellPersistence', staged.persist)).verified) note = note || '已下发，但模组没有确认重启保留';
			await reload();
			Kit.toast(note || '模组已确认', !!note);
		}
		async function reload() {
			const next = await C.read('radioReadback');
			radio = next.error && !radio.error ? radio : next;
			opt = await C.read('optStatus');
			paintState();
			stage();
			paintCells();
		}

		/* ---------- cells ---------- */
		function nearby() {
			const list = new Map(), serving = C.servingSignal(status);
			if (serving.pci != null && !status.stale) list.set(keyOf(serving), {...serving, current:true});
			for (const row of status.neighbours || []) if (!list.has(keyOf(row))) list.set(keyOf(row), row);
			for (const row of scan.rows || []) list.set(keyOf(row), {...row, ...list.get(keyOf(row)), operators:row.operators});
			return [...list.values()].sort((a, b) => !!b.current - !!a.current || (b.rsrp ?? -999) - (a.rsrp ?? -999));
		}
		function paintCells() {
			const list = nearby(), fixed = new Set(locks().map(keyOf)), mine = C.operator(status.operator);
			Kit.paint($('[data-cells]', root), list.length ? list.map(row => {
				const others = (row.operators || []).map(C.operator), foreign = others.length && mine && !others.includes(mine), key = keyOf(row);
				return html`<li><b>${C.cellName(row.technology, row.channel, row.pci)}</b><span class="muted ids">${foreign ? others.join('、') : C.rat(row.technology)}，信道 ${row.channel}</span>${Kit.cells(row.rsrp, -125, -70, false)}<output>${C.minus(row.rsrp)}${row.rsrp == null ? '' : ' dBm'}</output>
					<span class="act">${row.current ? html`<span class="live-tag">正在用</span>` : foreign ? html`<span class="muted">别家运营商</span>` : fixed.has(key) ? html`<span class="muted">已锁定</span>` : html`<button type="button" class="btn" data-w data-do="lock" data-cell="${key}" data-keep="${key}">锁定</button>`}</span></li>`;
			}) : html`<li class="muted">${status.error && !status.observed ? '读不到模组状态' : status.neighbours_unparsed ? '模组返回了认不出的格式，可以在 AT 终端里看原文' : '现在没有读到小区，可以扫描一次'}</li>`);
			const busy = ['queued','running'].includes(scan.state), button = $('[data-do="search"]', root);
			button.disabled = busy || !Kit.writable();
			button.textContent = busy ? '扫描中…' : scan.state === 'done' ? '再扫一次' : '扫描更多';
			$('[data-scan]', root).textContent = busy ? '正在扫描，最长约 3 分钟，期间可能断网。' : scan.state === 'failed' ? '上次扫描没有成功：' + (scan.error || '') : '';
			Kit.cls($('[data-scan]', root), 'muted', true);
		}
		function lock(row) {
			if (!row) return;
			const nr = C.isNR(row.technology), serving = C.servingSignal(status);
			const band = row.band || Number(C.bandOf(row.technology, row.channel)?.slice(1)) || 0, scs = row.scs || (keyOf(serving) === keyOf(row) ? serving.scs : 0);
			// The neighbour report has no subcarrier spacing, and a wrong one would leave the modem without a cell.
			if (nr && (!band || !scs)) return manual({...row, band}, '还差子载波间隔，邻区信息里没有。n78、n79、n41 一般是 30 kHz，n1、n3、n28 一般是 15 kHz。');
			Kit.ask('锁定 ' + C.cellName(row.technology, row.channel, row.pci) + '？', '会断网几秒。' + (auto() ? pause : '') + '锁定后只用这个小区，随时可以解除。', '锁定', false,
				() => submit(nr ? 'nr' : 'lte', row.pci, row.channel, nr ? scs : 0, nr ? band : 0));
		}
		async function submit(technology, pci, channel, scs, band) {
			const reply = await C.call('cellLock', technology, pci, channel, scs, band);
			if (reply.locks) radio = {...radio, locks:reply.locks};
			paintState();
			paintCells();
			Kit.toast(technology === 'unlock' ? reply.verified ? '已解除，由模组自己选小区' : '已下发，但模组没有确认' : reply.verified ? '已锁定，模组已确认' : '已下发，但模组没有确认', !reply.verified);
			window.setTimeout(refresh, 4000);
		}
		function manual(row = {}, hint = '') {
			const nr = !row.technology || C.isNR(row.technology), low = [1, 3, 5, 8, 28].includes(row.band);
			Kit.sheet({title:'手动锁定小区', ok:'锁定', body:html`${hint ? html`<p>${hint}</p>` : ''}<div class="field"><span>制式</span><div>${Kit.seg('制式', [['nr','5G'],['lte','4G']], nr ? 'nr' : 'lte', html`data-tech`)}</div></div>
				<div class="pair">${Kit.field('PCI', html`<input data-w data-f="pci" inputmode="numeric" value="${row.pci ?? ''}">`)}${Kit.field('信道', html`<input data-w data-f="channel" inputmode="numeric" value="${row.channel ?? ''}">`)}
				<div data-nr>${Kit.field('频段', html`<span class="with-unit">n<input data-w data-f="band" inputmode="numeric" value="${row.band || ''}"></span>`)}</div><div data-nr>${Kit.field('子载波间隔', html`<select data-w data-f="scs">${Kit.options([15, 30, 60, 120, 240].map(n => [n, n + ' kHz']), low ? 15 : 30)}</select>`)}</div></div>
				<p>会断网几秒。${auto() ? pause : ''}填错会连不上，随时可以解除。</p>`,
				mount(node) {
					const group = $('[data-tech]', node), sync = () => { for (const n of $$('[data-nr]', node)) n.hidden = Kit.chosen(group) !== 'nr'; };
					group.addEventListener('choose', sync);
					sync();
				},
				async onOk(node) {
					const f = name => $('[data-f="' + name + '"]', node), nrMode = Kit.chosen($('[data-tech]', node)) === 'nr';
					const pci = Kit.number(f('pci'), 'PCI', 0, nrMode ? 1007 : 503), channel = Kit.number(f('channel'), '信道', 0, nrMode ? 3279165 : 262143);
					const band = nrMode ? Kit.number(f('band'), '频段', 1, 512) : 0;
					await submit(nrMode ? 'nr' : 'lte', pci, channel, nrMode ? Number(f('scs').value) : 0, band);
				}});
		}
		function unlock() { Kit.ask('解除小区锁定？', '模组会重新选小区，可能断网几秒。' + (auto() ? pause : ''), '解除', false, () => submit('unlock', 0, 0, 0, 0)); }
		function reset() {
			Kit.ask('全部恢复默认？', '解除小区锁定，网络模式改回自动，频段恢复成修改前的列表。可能断网几秒。' + (auto() ? pause : ''), '恢复默认', false, async () => {
				const reply = await C.call('resetRadio');
				await reload();
				const kept = reply.skipped_bands?.length ? '没有原始列表，保留了' + reply.skipped_bands.map(k => names[k]).join('、') : '', note = [kept, unconfirmed(reply.unverified)].filter(Boolean).join('。');
				Kit.toast(note || '已恢复默认，模组已确认', !!note);
			});
		}
		function search() {
			Kit.ask('扫描附近的小区？', '最长约 3 分钟，期间可能断网。能找到其他运营商和更远的小区。', '开始扫描', false, async () => {
				scan = {state:'queued', ...await C.call('cells', true)};
				paintCells();
				C.soon(root, () => ['queued','running'].includes(scan.state), async () => { const next = await C.read('scanStatus'); if (next.state) scan = next; paintCells(); });
			});
		}
		async function refresh() {
			const next = await C.read('status');
			status = next.error ? {...status, stale:true} : next;
			paintCells();
			// Do not redraw the bands under someone's finger; only the live marker depends on the status.
			if (bar.hidden && !radio.error) paintSpectrum();
		}
		paintState();
		stage();
		paintCells();
		if (['queued','running'].includes(scan.state)) C.soon(root, () => ['queued','running'].includes(scan.state), async () => { const next = await C.read('scanStatus'); if (next.state) scan = next; paintCells(); });
		C.every(seconds, root, refresh);
		return root;
	}
}, C.nobuttons));
