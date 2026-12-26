'use strict';
'require view';
'require c8cell.dashboard as C';
'require cellular.ui-kit as Kit';

const html = Kit.html, $ = Kit.$;
const groups = [
	['常用', [['当前网络','AT+QNWINFO'],['服务小区','AT+QENG="servingcell"'],['邻区','AT+QENG="neighbourcell"'],['信号强度','AT+CSQ'],['SIM 状态','AT+CPIN?'],['固件版本','AT+CGMR']]],
	['模组和卡', [['连通测试','AT'],['功能模式','AT+CFUN?'],['厂商','AT+CGMI'],['型号','AT+CGMM'],['IMEI','AT+CGSN'],['IMSI','AT+CIMI'],['ICCID','AT+QCCID'],['本机号码','AT+CNUM']]],
	['注册和小区', [['信号详情','AT+CESQ'],['4G 注册','AT+CEREG?'],['5G 注册','AT+C5GREG?'],['运营商','AT+COPS?'],['数据附着','AT+CGATT?'],['4G 小区锁','AT+QNWLOCK="common/4g"'],['5G 小区锁','AT+QNWLOCK="common/5g"']]],
	['数据连接', [['拨号上下文','AT+CGACT?'],['APN 配置','AT+CGDCONT?'],['IP 地址','AT+CGPADDR=1'],['连接参数','AT+CGCONTRDP=1'],['4G QoS','AT+CGEQOSRDP=1'],['5G QoS','AT+C5GQOSRDP=1'],['全部 QoS','AT+CGEQOSRDP'],
		['5G 速率上限','AT+QNWCFG="nr5g_ambr"'],['4G 速率上限','AT+QNWCFG="lte_ambr"'],['网络配置项','AT+QNWCFG=?'],['USB 网络模式','AT+QCFG="usbnet"']]],
	['会断网，执行前确认', [['全频扫描','AT+QSCAN=3,0'],['制式设为自动','AT+QNWPREFCFG="mode_pref",AUTO'],['制式设为仅 4G','AT+QNWPREFCFG="mode_pref",LTE'],['制式设为仅 5G','AT+QNWPREFCFG="mode_pref",NR5G']]]
];
const KEEP = 20;

return view.extend(Object.assign({
	load() { return Kit.styles(); },
	render() {
		const wide = window.innerWidth > 960;
		const root = Kit.view(html`${Kit.head('高级设置')}${C.advancedTabs('cellular/advanced/at')}<section class="at"><div class="term"><div class="out" role="log" tabindex="0" aria-label="命令输出"></div>
			<form class="prompt"><span aria-hidden="true">›</span><input data-w maxlength="80" autocomplete="off" autocapitalize="off" spellcheck="false" aria-label="AT 命令" placeholder="输入 AT 命令"><button type="button" class="btn quiet" data-do="wipe">清屏</button><button type="submit" class="btn" data-w>发送</button></form></div>
			<nav class="cmds" aria-label="命令列表">${groups.map(([title, items], i) => html`<details${wide || !i ? html` open` : ''}><summary>${title}</summary>${items.map(([name, command]) => html`<button type="button" data-w data-do="pick" data-command="${command}">${name}<code>${command}</code></button>`)}</details>`)}</nav></section>`,
			{wipe() { out.replaceChildren(); }, pick(button) { input.value = button.dataset.command; submit(); }});
		const out = $('.cu-out', root), input = $('.cu-prompt input', root), button = $('.cu-prompt [type="submit"]', root), past = [];
		let at = 0, draft = '';

		// Results live only in this page; nothing is stored.
		function entry(command) {
			const node = Kit.fragment(html`<div><b>${command}</b><pre>…</pre><small></small></div>`).firstElementChild;
			out.append(node);
			while (out.children.length > KEEP) out.firstElementChild.remove();
			out.scrollTop = out.scrollHeight;
			return (text, note, bad) => {
				$('pre', node).textContent = text;
				Kit.cls($('pre', node), 'err', bad);
				$('small', node).textContent = note;
				out.scrollTop = out.scrollHeight;
			};
		}
		async function scanned() {
			for (const deadline = Date.now() + 245000; root.isConnected && Date.now() < deadline;) {
				const job = await C.call('scanStatus');
				if (job.state === 'done') return (job.cells || []).join('\n');
				if (job.state === 'failed') throw new Error(job.error || '扫描失败');
				await new Promise(resolve => setTimeout(resolve, 3000));
			}
			throw new Error('没有等到扫描结果，去网络锁定页看看');
		}
		async function submit() {
			const command = input.value.trim();
			if (!command || button.getAttribute('aria-busy') === 'true') return;
			if (past[past.length - 1] !== command) past.push(command);
			at = past.length;
			input.value = draft = '';
			await Kit.run(button, async () => {
				const begin = performance.now(), write = entry(command);
				const time = () => C.hm(new Date()) + '，' + ((performance.now() - begin) / 1000).toFixed(2) + ' 秒';
				if (!wide) $('.cu-term', root).scrollIntoView({block:'start', behavior:Kit.calm() ? 'auto' : 'smooth'});
				try {
					let reply = await C.call('atQuery', command, false);
					if (reply.confirm) {
						if (!await Kit.ask(/QSCAN/.test(command) ? '开始全频扫描？' : '切换制式？', reply.confirm, '继续', false)) return write('已取消', time());
						reply = await C.call('atQuery', command, true);
					}
					if (reply.scan) write('正在扫描，结果也会出现在网络锁定页…', '');
					const text = reply.scan ? await scanned() : reply.output;
					write((text ? text + '\n' : '') + 'OK', time());
				} catch (error) { write(Kit.message(error), time(), true); }
			});
			input.focus({preventScroll:true});
		}
		$('.cu-prompt', root).addEventListener('submit', event => { event.preventDefault(); submit(); });
		input.addEventListener('keydown', event => {
			if (!['ArrowUp','ArrowDown'].includes(event.key) || !past.length) return;
			event.preventDefault();
			if (at === past.length) draft = input.value;
			at = Kit.clamp(at + (event.key === 'ArrowUp' ? -1 : 1), 0, past.length);
			input.value = past[at] ?? draft;
		});
		return root;
	}
}, C.nobuttons));
