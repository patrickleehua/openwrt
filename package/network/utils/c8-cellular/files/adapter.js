'use strict';
'require baseclass';
'require rpc';
'require c8cell.dashboard as C';
'require cellular.ui-kit as Kit';

const save = rpc.declare({object:'c8.cellular', method:'saveAdapter',
	params:['at_port','refresh_seconds'], reject:true, nobatch:true});

return baseclass.extend({
	async form() {
		const initial = await C.adapterSettings(), writable = !!L.hasViewPermission();
		if (initial.error) return Kit.card('平台适配器', [E('p',{},C.text(initial.error))]);
		const ports = E('select', {class:'cbi-input-select'});
		ports.appendChild(E('option',{value:''},'自动识别'));
		for (const path of new Set([...(initial.ports || []),initial.at_port].filter(Boolean)))
			ports.appendChild(E('option',{value:path},C.text(path)));
		ports.value = initial.at_port || '';
		const interval = E('input',{type:'number',class:'cbi-input-text',min:5,max:60,step:1,required:true});
		interval.value = initial.refresh_seconds ?? 10;
		ports.disabled = interval.disabled = !writable;
		const result = E('p',{'aria-live':'polite'});
		return Kit.card('平台适配器', [
			Kit.field('移远 AT 串口',ports), Kit.field('页面刷新间隔（秒）',interval),
			Kit.action('保存适配设置', async () => {
				if (!interval.reportValidity()) return;
				const saved = await save(ports.value,interval.valueAsNumber);
				if (saved.error) throw new Error(saved.error);
				ports.value = saved.at_port;
				interval.value = saved.refresh_seconds;
				result.textContent = '已保存。重新打开蜂窝页面后使用新的刷新间隔。';
			},{disabled:!writable,kind:'apply'}), result
		]);
	}
});
