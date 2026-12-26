'use strict';
'require view';
'require c8cell.dashboard as C';
'require cellular.ui-kit as Kit';

const html = Kit.html, $ = Kit.$;
const usb = {'0':'QMI', '1':'ECM', '2':'MBIM', '3':'RNDIS'};
function luhn(text) {
	return [...text].reduce((sum, ch, i) => { const n = ch * (i % 2 ? 2 : 1); return sum + Math.floor(n / 10) + n % 10; }, 0) % 10 === 0;
}

return view.extend(Object.assign({
	load() {
		return Promise.all([C.status(), C.read('platformInfo'), C.read('adapterSettings'), C.read('extrasStatus'), C.pollInterval(), Kit.styles()]);
	},
	render([status, info, adapter, extra, seconds]) {
		const root = Kit.view(html`${Kit.head('高级设置')}${C.advancedTabs('cellular/advanced/modem')}<section class="say" data-say aria-live="polite"></section>
			<div class="two" style="margin-top:4px"><section><div class="sec-title"><h2>设置</h2></div><ul class="rows" style="margin-top:12px"><li data-ims></li><li data-imei></li>
			${Kit.row('AT 串口', '自动识别不对时才需要指定', html`<select class="sel" data-w data-port aria-label="AT 串口">${Kit.options([['','自动识别'], ...[...new Set([...(adapter.ports || []), adapter.at_port].filter(Boolean))].map(p => [p, p])], adapter.at_port || '')}</select>`)}
			${Kit.row('页面刷新间隔', '蜂窝相关页面多久更新一次', html`<select class="sel" data-w data-refresh aria-label="页面刷新间隔">${Kit.options([...new Set([5, 10, 15, 30, 60, adapter.refresh_seconds || 10])].sort((a, b) => a - b).map(n => [n, n + ' 秒']), adapter.refresh_seconds || 10)}</select>`)}</ul></section>
			<section><div class="sec-title"><h2>模组信息</h2><small class="muted" data-read></small></div><div data-info></div>
			<div class="sec-title" style="margin-top:28px"><h2>排查问题</h2></div><ul class="rows" style="margin-top:10px">${Kit.row('诊断文件', '不含卡号、短信和 IP 地址', html`<button type="button" class="btn" data-do="diagnostics">下载</button>`)}
			${Kit.row('小区数据', '当前信号、邻区和扫描结果', html`<button type="button" class="btn" data-do="cells">下载</button>`)}</ul></section></div>`,
			{redial, off, on, cycle, imei, diagnostics, cells});
		const port = $('[data-port]', root), pace = $('[data-refresh]', root);
		let cycling = null;

		function headline(state) {
			if (cycling) return Kit.say(cycling.title, '大约要一两分钟，期间没有蜂窝网。' + (cycling.stay ? '先别关这个页面。' : ''));
			if (state === 'scan') return Kit.say('模组正在扫描附近的小区', '最长约 3 分钟，期间可能断网，扫完会自动恢复。');
			if (state === 'off') return Kit.say('模组已关闭，蜂窝网停用中', '重启 C8 也会保持关闭，直到在这里打开。', html`<button type="button" class="btn primary" data-w data-do="on">打开模组</button>`);
			if (state === 'lost') return Kit.say('模组没有响应', (status.observed ? '最后一次收到数据是 ' + C.when(status.observed) + '，' : '开机后还没有收到过数据，') + '正在自动重试。等几分钟还不行，就断电重启模组。', html`<button type="button" class="btn primary" data-w data-do="cycle">断电重启模组</button>`);
			if (C.held(extra)) {
				const {title, note} = C.holdText(extra);
				return Kit.say(title, '模组本身正常。' + note + '暂停期间重新拨号不起作用。', C.raise);
			}
			const heat = status.temperature_c != null ? '，' + status.temperature_c + ' °C' : '';
			const acts = html`<button type="button" class="btn" data-w data-do="redial">重新拨号</button><button type="button" class="btn danger" data-w data-do="off">关闭模组</button>`;
			return status.up ? Kit.say('模组运行正常' + heat, '已连接 ' + (C.duration(status.uptime) || '') + '。上不了网时，先试试重新拨号。', acts) :
				Kit.say(status.pending ? '模组正在拨号' + heat : '模组在线，但没有连上网' + heat, [C.simStates[status.sim] && status.sim !== 'READY' ? 'SIM 卡' + C.simStates[status.sim] : '', status.link_action].filter(Boolean).join('，'), acts);
		}
		function show() {
			const state = C.modemState(status), dead = !!state || cycling, supported = /RM520N-CN/i.test(info.model || status.model || '');
			Kit.paint($('[data-say]', root), headline(state));
			const ims = (info.ims || '').split(',')[0], known = ['0','1','2'].includes(ims);
			const items = [['0','关闭'],['1','开启'], ...(ims === '2' ? [['2','运营商默认']] : [])];
			Kit.paint($('[data-ims]', root), html`<div><b>IMS 注册</b><span class="muted">${dead ? '模组恢复后才能改' : !supported ? '只支持 RM520N-CN' : known ? '影响语音和部分短信，改了会重新注册网络' : '暂时读不到现在的设置'}</span></div>${Kit.seg('IMS 注册', items, ims)}`);
			for (const button of Kit.$$('[data-ims] button', root)) button.disabled = dead || !supported || !known || !Kit.writable();
			const outside = (status.active || 'external') === 'external';
			Kit.paint($('[data-imei]', root), html`<div><b>IMEI</b><span class="muted">${dead ? '模组恢复后才能读取和修改' : !supported ? '只支持 RM520N-CN' : outside ? '设备的身份号码，改动会永久写进模组' : '改用外置 SIM 时才能修改'}</span></div><button type="button" class="btn" data-w data-do="imei"${dead || !supported || !outside ? html` disabled` : ''}>修改</button>`);
			$('[data-read]', root).textContent = info.observed ? dead ? '上次读到，' + C.when(info.observed) : C.when(info.observed) + ' 读取' : '';
			Kit.paint($('[data-info]', root), Kit.facts([['型号', [status.vendor, info.model || status.model].filter(Boolean).join(' ')], ['固件', info.firmware], ['设备', info.board], ['数据接口', info.data_device], ['USB 驱动', info.usb_driver], ['USB 网络模式', usb[info.usb_mode] || info.usb_mode]]));
		}
		async function refresh() {
			const [nextStatus, nextInfo, nextExtra] = await Promise.all([C.status(), C.read('platformInfo'), C.read('extrasStatus')]);
			status = nextStatus.error ? {...status, stale:true} : nextStatus;
			// A busy modem answers without the two values it had to be asked for; keep the ones already known.
			if (!nextInfo.error) info = {...nextInfo, ims:nextInfo.ims || info.ims, usb_mode:nextInfo.usb_mode || info.usb_mode};
			if (!nextExtra.error) extra = nextExtra;
			if (cycling && status.enabled !== false && !C.modemState(status) && status.observed > cycling.since) { cycling = null; Kit.toast('模组恢复了'); }
			show();
		}
		root.addEventListener('choose', event => {
			const group = event.target, {value, before} = event.detail, words = value === '1' ? '开启' : '关闭';
			Kit.ask(words + ' IMS 注册？', '会重新注册网络，断网几秒。' + (value === '0' ? '关掉后可能收不到部分短信。' : ''), words, false, async () => {
				await C.call('setModemField', 'ims', before, value);
				info.ims = value;
				show();
				Kit.toast('模组已确认，IMS ' + words);
			}).then(done => { if (!done) Kit.choose(group, before); });
		});
		for (const node of [port, pace]) node.addEventListener('change', () => Kit.run(node, async () => {
			if (adapter.error) throw new Error(C.unread + '，要先刷新页面');
			const saved = await C.call('saveAdapter', port.value, Number(pace.value));
			adapter = {...adapter, ...saved};
			C.resetInterval();
			Kit.toast('已保存');
		}, error => {
			port.value = adapter.at_port || '';
			pace.value = adapter.refresh_seconds || 10;
			Kit.toast(Kit.message(error), true);
		}));

		function redial() { Kit.ask('重新拨号？', '会断网几十秒。如果你正通过蜂窝远程打开这个页面，也会一起断开。', '重新拨号', false, () => C.redial(root, refresh)); }
		function off() {
			Kit.ask('关闭蜂窝模组？', '蜂窝会断开，重启后也保持关闭。没有接有线的话，局域网设备都上不了网。', '关闭', true, async () => {
				await C.call('power', false);
				status = {...status, enabled:false, up:false};
				show();
			});
		}
		async function on() {
			await C.call('power', true);
			status = {...status, enabled:true};
			booting('正在打开模组');
		}
		function booting(title, stay) {
			const mine = cycling = {title, stay, since:Date.now() / 1000};
			show();
			window.setTimeout(() => { if (cycling === mine) { cycling = null; if (root.isConnected) show(); } }, 180000);
		}
		function cycle() {
			Kit.ask('断电重启模组？', '大约要一两分钟，期间没有蜂窝网。过程中别关页面，不然模组可能停在关闭状态。', '断电重启', false, async () => {
				await C.call('power', false);
				booting('正在断电重启模组', true);
				// Leaving the modem off would be worse than the fault being fixed, so insist.
				for (let tries = 0;; tries++) {
					await new Promise(resolve => setTimeout(resolve, 3000));
					try { await C.call('power', true); break; }
					catch (error) { if (tries >= 9) { cycling = null; status = {...status, enabled:false}; show(); throw new Error('模组关了，但没能重新打开：' + Kit.message(error)); } }
				}
				booting('正在断电重启模组');
			});
		}
		async function imei() {
			const current = (await C.call('modemIdentity')).imei;
			if (!current) throw new Error('没有读到现在的 IMEI，稍后再试');
			await Kit.sheet({title:'修改 IMEI', ok:'写入模组', risk:true, body:html`<div class="field"><span>现在的 IMEI，先复制留底</span><button type="button" class="code" data-copy>${current}<span>复制</span></button></div>
				${Kit.field('新的 IMEI', html`<input data-w inputmode="numeric" maxlength="15" autocomplete="off" placeholder="15 位数字">`)}<p>IMEI 是设备的身份号码，会永久写进模组。改错可能注册不上网络，在一些地区改写也不合法。</p>`,
				mount(node) { $('[data-copy]', node).onclick = async event => { const label = $('span', event.currentTarget); await Kit.copy(current); label.textContent = '已复制'; }; },
				async onOk(node) {
					const value = $('input', node).value.trim();
					if (!/^\d{15}$/.test(value)) throw new Error('IMEI 要 15 位数字');
					if (!luhn(value) || new Set(value).size === 1) throw new Error('最后一位校验不对，检查有没有抄错');
					if (!(await C.call('setModemField', 'imei', current, value)).verified) throw new Error('已经下发，但没有读回新的号码');
					Kit.toast('模组已确认写入');
				}});
		}
		async function diagnostics() { Kit.download('c8-660-diagnostics.json', (await C.call('diagnostics')).report); }
		async function cells() {
			const [now, scan] = await Promise.all([C.call('status'), C.read('scanStatus')]);
			Kit.download('c8-660-cells.json', {observed:now.observed, stale:now.stale, signals:now.signals, serving:now.serving, neighbours:now.neighbours, scan});
		}
		show();
		C.every(seconds, root, refresh);
		return root;
	}
}, C.nobuttons));
