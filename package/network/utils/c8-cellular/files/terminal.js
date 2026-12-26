'use strict';
'require view';
'require rpc';
'require ui';

const issue = rpc.declare({object:'c8term', method:'token', reject:true, nobatch:true});

return view.extend({
	render: function() {
		const frame = E('div');
		const embedded = window.location.protocol === 'http:';
		function connect(popout) {
			const tab = popout ? window.open('about:blank','_blank') : null;
			if (popout && !tab) {
				ui.addNotification(null,E('p',{},['请允许打开终端窗口。']));
				return;
			}
			if (tab) tab.opener = null;
			return issue().then(function(r) {
				if (r.ok !== 1 || !/^[a-f0-9]{32}$/.test(r.token) || !/^(?:\d{1,3}\.){3}\d{1,3}$/.test(r.lan)
					|| !Number.isInteger(r.port) || r.port < 1 || r.port > 65535)
					throw new Error('终端未就绪，请检查 LAN 地址与 ttyd 服务。');
				const url = 'http://' + r.lan + ':' + r.port + '/?arg=' + r.token;
				if (tab) tab.location.replace(url);
				else if (!embedded) window.location.replace(url);
				else frame.replaceChildren(E('iframe',{src:url,title:'C8 系统终端',referrerpolicy:'no-referrer',
					style:'width:100%;height:65vh;min-height:360px;border:0'}));
			}).catch(function(error) {
				if (tab) tab.close();
				ui.addNotification(null,E('p',{},[String(error.message || error)]));
			});
		}
		const actions = E('div',{class:'cbi-section'},[
			E('p',{},['终端以 root 身份运行，通过局域网 HTTP 连接。空闲 15 分钟后自动关闭。']),
			E('button',{class:'btn',click:() => connect(false)},['重新连接']),
			E('button',{class:'btn',click:() => connect(true)},['在新窗口打开'])
		]);
		connect(false);
		return E('div',{},[E('h2',{},['系统终端']),actions,frame]);
	},
	handleSaveApply:null, handleSave:null, handleReset:null
});
