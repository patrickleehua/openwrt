'use strict';
'require view';
'require rpc';
'require cellular.ui-kit as Kit';


const query = rpc.declare({object:'c8.cellular', method:'atQuery', params:['command','confirmed'], reject:true, nobatch:true});
const scanStatus = rpc.declare({object:'c8.cellular',method:'scanStatus',reject:true,nobatch:true});
const groups = [
	['基础', ['AT','AT+CFUN?','AT+CPIN?','AT+CGMI','AT+CGMM','AT+CGMR','AT+QCCID','AT+CIMI','AT+CGSN','AT+CNUM']],
	['注册和信号', ['AT+CSQ','AT+CESQ','AT+CEREG?','AT+C5GREG?','AT+COPS?','AT+CGATT?']],
	['数据连接', ['AT+QNWCFG=?','AT+CGACT?','AT+CGDCONT?','AT+CGPADDR=1','AT+CGCONTRDP=1','AT+CGEQOSRDP=1','AT+C5GQOSRDP=1','AT+CGEQOSRDP','AT+QNWCFG="nr5g_ambr"','AT+QNWCFG="lte_ambr"','AT+QCFG="usbnet"','AT+QNWINFO']],
	['移远小区信息', ['AT+QENG="servingcell"','AT+QENG="neighbourcell"','AT+QNWLOCK="common/4g"','AT+QNWLOCK="common/5g"']],
	['扫描与选网', ['AT+QSCAN=3,0','AT+QNWPREFCFG="mode_pref",AUTO','AT+QNWPREFCFG="mode_pref",LTE','AT+QNWPREFCFG="mode_pref",NR5G']]
];

return view.extend({
	handleSave: null,
	handleSaveApply: null,
	handleReset: null,

	render() {
		if (!document.getElementById('c8-at-styles'))
			document.head.appendChild(E('link',{id:'c8-at-styles',rel:'stylesheet',href:L.resource('c8cell/at.css')}));
		const writable = L.hasViewPermission();
		const history = [], entries = [];
		let cursor = 0, draft = '';
		const state = E('p',{class:'c8-at-state','aria-live':'polite'},'选择一个诊断查询，结果只保留在当前浏览器会话中。');
		const log = E('pre',{class:'c8-at-log',role:'log',tabindex:0,'aria-label':'诊断查询输出'},'就绪。');
		const historyList = E('div',{class:'c8-at-history'},'暂无记录');
		const input = E('input',{type:'text',class:'cbi-input-text',maxlength:80,autocomplete:'off',
			spellcheck:'false','aria-label':'AT 命令',placeholder:'输入 AT 命令（↑↓ 翻历史，Enter 执行）'});
		input.disabled = !writable;
		function renderLog() {
			log.replaceChildren(...(entries.length ? entries : ['就绪。']));
			log.scrollTop = log.scrollHeight;
		}
		function choose(value) {
			input.value = value;
			cursor = history.length;
			input.focus();
		}
		function renderHistory() {
			historyList.replaceChildren(...history.slice().reverse().map(value => E('button',{
				type:'button',class:'btn cbi-button-neutral',click:() => choose(value)
			},document.createTextNode(value))));
		}
		const run = Kit.action('发送', async () => {
			const command = input.value.trim();
			if (!command) return;
			if (history.at(-1) !== command) history.push(command);
			if (history.length > 20) history.shift();
			cursor = history.length;
			renderHistory();
			const start = performance.now();
			const line = (style, text) => E('span',{class:'c8-at-'+style},document.createTextNode(text+'\n'));
			const entry = E('span',{},[line('cmd','['+new Date().toLocaleTimeString()+'] > '+command)]);
			try {
				let result = await query(command,false);
				if (result.confirm) {
					if (!await Kit.confirm({title:'执行 AT 命令',message:result.confirm,acceptLabel:'继续操作'})) return;
					result = await query(command,true);
				}
				if (result.error) throw new Error(result.error);
				if (result.scan) {
					state.textContent = '正在后台扫描，可在网络锁定页查看并选择结果。';
					const deadline = Date.now()+245000;
					while (state.isConnected && Date.now()<deadline) {
						const job = await scanStatus();
						if (job.state === 'done') { result.output = (job.cells || []).join('\n'); break; }
						if (job.state === 'failed' || job.error) throw new Error(job.error || '扫描失败');
						await new Promise(resolve => setTimeout(resolve,3000));
					}
					if (result.output == null) throw new Error('未收到最终扫描结果，请到网络锁定页查看');
				}
				if (result.output) entry.append(line('data',result.output));
				entry.append(line('ok','OK'));
				state.textContent = '查询完成：'+command;
			} catch (error) {
				entry.append(line('err','错误：'+error.message));
				state.textContent = '查询未执行：'+(error.message || error);
			}
			entry.append(line('meta','耗时 '+((performance.now()-start)/1000).toFixed(2)+' 秒'));
			entries.push(entry);
			if (entries.length > 20) entries.shift();
			renderLog();
		},{disabled:!writable,busyLabel:'查询中…',kind:'apply'});
		input.addEventListener('keydown', event => {
			if (event.key === 'Enter') {
				event.preventDefault();
				run.click();
			} else if (['ArrowUp','ArrowDown'].includes(event.key) && history.length) {
				event.preventDefault();
				if (cursor === history.length) draft = input.value;
				cursor = Math.max(0,Math.min(history.length,cursor+(event.key === 'ArrowUp' ? -1 : 1)));
				input.value = history[cursor] ?? draft;
			}
		});
		return Kit.panel(E('div',{class:'c8-at'}, [
			E('div',{class:'c8-at-heading'},[E('div',{},[E('h2',{},'AT 终端'),E('p',{class:'cellular-ui-muted'}, writable ? '支持标准 AT 查询，扫描和切换制式会要求确认。' : '管理员可运行 RM520N-CN 诊断查询。')])]),
			E('section',{class:'c8-at-console'},[E('div',{class:'c8-at-toolbar'},[input,run,Kit.action('清屏',() => { entries.length=0; state.textContent='查询记录已清空。'; renderLog(); })]),state,
			E('div',{class:'c8-at-body'},[log,E('div',{},[E('h3',{},'会话历史'),historyList])]),
			...groups.map(([title,commands]) => E('div',{class:'c8-at-group'},[
				E('h3',{},title),
				...commands.map(command => Kit.action(command,() => choose(command),{disabled:!writable}))
			]))])
		]));
	}
});
