'use strict';
'require view';
'require rpc';
'require poll';
'require cellular.ui-kit as Kit';

const rpcStatus = rpc.declare({object:'c8.cellular', method:'ttlStatus', reject:true, nobatch:true});
const rpcSave = rpc.declare({object:'c8.cellular', method:'setTtl',
	params:['enabled','ttl','hop_limit'], reject:true, nobatch:true});

function ttlInput(value, disabled) {
	const node = E('input', {type:'number', min:0, max:255, step:1, class:'cbi-input-text'});
	node.value = value ?? 0;
	node.disabled = disabled;
	return node;
}

return view.extend({
	handleSave: null,
	handleSaveApply: null,
	handleReset: null,
	load() {
		return rpcStatus().catch(error => ({error:error.message}));
	},
	render(initial) {
		const writable = !!L.hasViewPermission();
		const enabled = E('input', {type:'checkbox'});
		const ttl = ttlInput(initial.ttl, !writable);
		const limit = ttlInput(initial.hop_limit, !writable);
		const status = E('p', {'aria-live':'polite'});
		const actual = E('p');
		let saved = initial;
		let dirty = false, saving = false, revision = 0;
		enabled.disabled = !writable;
		for (const control of [enabled, ttl, limit])
			control.addEventListener('input', () => { dirty = true; });
		function show(state) {
			if (!state.error) saved = state;
			if (!dirty && !state.error) {
				enabled.checked = !!state.enabled;
				ttl.value = state.ttl ?? 0;
				limit.value = state.hop_limit ?? 0;
			}
			const label = state.error ? '状态读取失败' : state.active ? '规则已生效' : state.enabled ? '等待生效' : '已关闭';
			const detail = [state.device, state.error || state.reason].filter(s => s && s !== label).join(' · ');
			status.replaceChildren(Kit.badge(label,state.error || state.enabled && !state.active ? 'warning' :
				state.active ? 'success' : 'neutral'), detail ? document.createTextNode(' '+detail) : '');
			actual.textContent = '当前配置 · IPv4 TTL '+(saved.enabled && saved.ttl ? saved.ttl : '关闭')+
				' · IPv6 Hop Limit '+(saved.enabled && saved.hop_limit ? saved.hop_limit : '关闭');
		}
		show(initial);
		poll.add(async () => {
			if (saving) return;
			const before = revision;
			try {
				const state = await rpcStatus();
				if (revision === before) show(state);
			} catch (error) {
				if (revision === before) show({error:error.message});
			}
		}, 10);
		async function apply(active, ipv4, ipv6) {
			if (saving) return;
			saving = true;
			revision++;
			for (const control of [enabled,ttl,limit]) control.disabled = true;
			try {
				const result = await rpcSave(active, ipv4, ipv6);
				if (result.error) throw new Error(result.error);
				dirty = false;
				show(result);
			} finally {
				for (const control of [enabled,ttl,limit]) control.disabled = !writable;
				saving = false;
			}
		}
		const save = Kit.action('应用设置', async () => {
			if ([ttl,limit].some(input => input.value === '' || !input.validity.valid))
				throw new Error('请输入 0 至 255 的整数');
			if (enabled.checked && !(Number(ttl.value) || Number(limit.value)))
				throw new Error('开启时至少配置 IPv4 或 IPv6 中的一项');
			await apply(enabled.checked, Number(ttl.value), Number(limit.value));
		}, {disabled:!writable, kind:'apply', busyLabel:'应用中…'});
		const preset = value => Kit.action('双栈设为 '+value, () => apply(true,value,value), {disabled:!writable});
		const clear = Kit.action('关闭规则', () => apply(false,0,0), {disabled:!writable});
		const off4 = Kit.action('关闭 IPv4',() => apply(!!(saved.enabled && saved.hop_limit),0,saved.hop_limit || 0),
			{disabled:!writable});
		const off6 = Kit.action('关闭 IPv6',() => apply(!!(saved.enabled && saved.ttl),saved.ttl || 0,0),
			{disabled:!writable});
		return Kit.panel([
			E('h2',{},'蜂窝 TTL 与跳数限制'),
			Kit.card('蜂窝出站设置', [
				status,actual,
				Kit.field('启用蜂窝出站设置',enabled),
				Kit.field('IPv4 TTL',ttl), Kit.field('IPv6 跳数限制',limit),
				E('div',{class:'c8-controls'},[preset(64),preset(65),preset(128),off4,off6,clear]),
				save
			], '仅匹配从 LAN 转发到移远蜂窝接口的流量。64 是常见设备默认值；填 0 可跳过对应协议。防火墙开启流量分载时，规则等待分载关闭。')
		]);
	}
});
