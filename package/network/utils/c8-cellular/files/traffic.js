'use strict';
'require baseclass';
'require c8cell.dashboard as C';
'require cellular.ui-kit as Kit';

const maxQuota = 2147483647;
const defaults = {name: '', daily_quota_mib: 0, quota_mib: 0, cycle_day: 1};
const policyDefaults = {mode:'total', warn:90, daily_cut:false, cycle_cut:false};
const modeNames = {total:'上下行合计', rx:'仅下载', tx:'仅上传'};

function quantity(input) {
	if (!input.reportValidity())
		throw new Error('请检查流量额度或结算日');
	return input.valueAsNumber;
}

function table(headers, entries) {
	return E('div', {class:'c8-scroll'}, E('table', {class:'table'}, [
		E('thead', {}, E('tr', {}, headers.map(label => E('th', {scope:'col'}, C.text(label))))),
		E('tbody', {}, entries.map(entry => E('tr', {class:'tr'}, entry.map((value, index) =>
			E(index === 0 ? 'th' : 'td', index === 0 ? {scope:'row'} : {}, value instanceof Node ? [value] : C.text(value))))))
	]));
}

function meter(title, totals, quota, used = totals.rx + totals.tx, warn = 90) {
	const capacity = quota * 1048576;
	const reached = capacity > 0 && used >= capacity;
	return E('div',{class:'c8-traffic-kpi'},[
		E('strong',{},C.text(C.bytes(used))),E('div',{},C.text(title)),
		E('small',{},C.text('↓ '+C.bytes(totals.rx)+' · ↑ '+C.bytes(totals.tx))),
		capacity ? E('p', {class:'c8-form'}, [
			E('progress', {'aria-label':title + '已用比例', value:Math.min(used, capacity), max:capacity}),
			' ', C.text(reached ? '已达额度' : (100*used >= warn*capacity ? '接近额度 · ' : '') + '剩余 ' + C.bytes(capacity - used))
		]) : null
	].filter(Boolean));
}

function usageCards(data, plan, observed) {
	if (!data || data.error)
		return [Kit.card('流量统计', E('p', {}, C.text(data?.error || '等待流量采集')))];

	const pending = data.quota_mib !== plan.quota_mib || data.daily_quota_mib !== plan.daily_quota_mib ||
		data.cycle_day !== plan.cycle_day;
	const date = data.date || '';
	const end = data.cycle_end ? ' 至 ' + data.cycle_end + '（不含）' : '';
	const period = [data.cycle_start, end].join('');
	const rows = Object.entries(data.recent_days || data.daily || {}).sort(([a], [b]) => b.localeCompare(a));
	const peak = Math.max(1,...rows.map(([,value]) => value.rx + value.tx));
	const cards = [Kit.card(plan.name || '蜂窝流量统计', [
		E('div',{class:'c8-traffic-summary'},[
			data.today ? meter('今日用量' + (date ? ' · ' + date : ''),data.today,data.daily_quota_mib,data.daily_used,plan.warn) : '',
			meter('周期用量' + (period ? ' · ' + period : ''),data,data.quota_mib,data.used,plan.warn)
		]),
		E('div',{class:'c8-traffic-details'},[['周期下载',C.bytes(data.rx)],['周期上传',C.bytes(data.tx)],
			['计量方向',modeNames[data.mode || 'total']],...(data.days_left ? [['本期剩余',data.days_left+' 天']] : []),
			...(data.adjustment ? [['本期校准量',(data.adjustment > 0 ? '+' : '−')+C.bytes(Math.abs(data.adjustment))]] : []),
			['周期额度',data.quota_mib ? C.bytes(data.quota_mib*1048576) : '关闭']].map(([key,value]) =>
			E('div',{},[E('span',{},key),E('strong',{},C.text(value))]))),
		!observed || Date.now()/1000-observed > 90 ? E('p',{},'统计数据待更新') : '',
		data.hold ? E('p',{class:'c8-notice'},C.text('已达'+data.hold+'，已请求暂停蜂窝数据。额度恢复后自动重拨。')) : '',
		pending ? E('p', {class:'c8-notice'}, C.text('流量统计将在下一次采集时应用套餐设置。')) : null
	].filter(Boolean))];
	cards.push(Kit.card('按日明细', rows.length ? table(['日期','用量','下载','上传','合计'],
		rows.map(([date, totals]) => [date,E('div',{class:'c8-traffic-bar',role:'meter','aria-label':date+' 用量',
			'aria-valuemin':0,'aria-valuemax':peak,'aria-valuenow':totals.rx+totals.tx},
			[E('i',{style:'width:'+100*(totals.rx+totals.tx)/peak+'%'})]),C.bytes(totals.rx),C.bytes(totals.tx),C.bytes(totals.rx + totals.tx)]))
		: E('p', {}, C.text('尚无每日记录'))));
	const cycles = Object.entries(data.cycles || {}).sort(([a],[b]) => b.localeCompare(a));
	cards.push(Kit.card('按计费周期',table(['账期','下载','上传','计费用量'],
		[[period || '当前账期',data],...cycles].map(([label,totals]) =>
			[label,C.bytes(totals.rx),C.bytes(totals.tx),C.bytes(totals.used ?? data.cycle_used?.[label] ?? (totals.rx+totals.tx))])),
		'按配置的结算日汇总最近 95 天记录。'));
	const slots = Object.entries(data.by_slot || {});
	if (slots.length)
		cards.push(Kit.card('分卡流量', table(['卡槽','下载','上传','合计'],
			slots.map(([slot, totals]) => [C.slots[slot] || '未归属',C.bytes(totals.rx),C.bytes(totals.tx),
				C.bytes(totals.rx + totals.tx)]))));
	return cards;
}

const field = Kit.field;

function page(initial, save, savePolicy, editUsage) {
	let plan = {...defaults, ...policyDefaults, ...initial.traffic_plan};
	let dirty = false, saving = false;
	const stats = E('div');
	const writable = L.hasViewPermission();
	const name = E('input', {class:'cbi-input-text', type:'text', maxlength:96});
	const number = (min, max) => E('input', {class:'cbi-input-text', type:'number', min, max, required:'required'});
	const daily = number(0, maxQuota), quota = number(0, maxQuota), day = number(1, 31);
	const controls = [name, daily, quota, day];
	for (const control of controls) {
		control.disabled = !writable;
		control.addEventListener('input', () => { dirty = true; });
	}
	const showPlan = () => {
		name.value = plan.name;
		daily.value = plan.daily_quota_mib;
		quota.value = plan.quota_mib;
		day.value = plan.cycle_day;
	};
	let published = initial;
	const showUsage = () => {
		const scroll = Array.from(stats.querySelectorAll('.c8-scroll'), node => node.scrollLeft);
		stats.replaceChildren(...usageCards(published.usage, plan, published.observed));
		stats.querySelectorAll('.c8-scroll').forEach((node,index) => { node.scrollLeft = scroll[index] || 0; });
	};
	function refresh(data) {
		published = data;
		if (published.traffic_plan && !saving && !dirty) {
			plan = {...defaults, ...policyDefaults, ...published.traffic_plan};
			showPlan();
		}
		showUsage();
	}
	showPlan();
	refresh(initial);

	const apply = Kit.action('保存流量套餐', async () => {
		const label = name.value.trim();
		if (Array.from(label).length > 48)
			throw new Error('套餐名称最多 48 个字符');
		const values = [label, quantity(daily), quantity(quota), quantity(day)];
		saving = true;
		for (const control of controls)
			control.disabled = true;
		try {
			plan = {...plan,...(await save(...values)).plan};
			dirty = false;
			showPlan();
			showUsage();
			Kit.notice('流量套餐已保存。');
		} finally {
			saving = false;
			for (const control of controls)
				control.disabled = !writable;
		}
	}, {disabled:!writable, busyLabel:'正在保存…', kind:'apply'});
	const preset = (label, mib) => Kit.action(label, () => {
		quota.value = mib;
		dirty = true;
	}, {disabled:!writable});
	const quotaPresets = E('div',{class:'c8-controls'},[
		preset('1 GiB',1024),preset('10 GiB',10240),preset('50 GiB',51200),preset('100 GiB',102400)
	]);
	const mode = E('select',{class:'cbi-input-select','aria-label':'计量方向'},Object.entries(modeNames).map(([value,label]) =>
		E('option',{value},C.text(label))));
	const warn = number(1, 100), dailyCut = E('input',{type:'checkbox'}), cycleCut = E('input',{type:'checkbox'});
	let policyDirty = false;
	const policyControls = [mode,warn,dailyCut,cycleCut];
	for (const control of policyControls) {
		control.disabled = !writable;
		control.addEventListener('input',() => { policyDirty = true; });
	}
	function showPolicy() {
		mode.value = plan.mode;
		warn.value = plan.warn;
		dailyCut.checked = plan.daily_cut;
		cycleCut.checked = plan.cycle_cut;
	}
	showPolicy();
	const policyApply = Kit.action('保存计量规则',async () => {
		const threshold = quantity(warn);
		if (((dailyCut.checked && !plan.daily_cut) || (cycleCut.checked && !plan.cycle_cut)) &&
			!await Kit.confirm({title:'达到额度时暂停蜂窝数据',message:'到达选定的每日或周期额度会断开蜂窝连接。次日、新账期、提高额度或关闭此规则后自动恢复。',acceptLabel:'启用'})) return;
		policyControls.forEach(el => { el.disabled = true; });
		try {
			Object.assign(plan,await savePolicy(mode.value,threshold,dailyCut.checked,cycleCut.checked));
			policyDirty = false;
			showPolicy();
			showUsage();
			Kit.notice('计量规则已保存。');
		} finally { policyControls.forEach(el => { el.disabled = !writable; }); }
	},{disabled:!writable,kind:'apply'});
	const corrected = E('input',{type:'number',min:0,max:1000000,step:'any',required:'required',
		class:'cbi-input-text',placeholder:'运营商已计费用量'});
	corrected.disabled = !writable;
	async function edit(operation,bytes) {
		const current = published.usage;
		if (!current?.cycle_start) throw new Error('等待流量采集');
		const reply = await editUsage(operation,bytes,current.cycle_start,current.mode || 'total');
		published = {...published,usage:reply.usage,observed:Date.now()/1000};
		showUsage();
	}
	const calibrate = Kit.action('校准本期用量',async () => {
		await edit('calibrate',String(Math.round(quantity(corrected)*1073741824)));
		corrected.value = '';
		Kit.notice('本期计费用量已校准。');
	},{disabled:!writable});
	const clear = Kit.action('清空统计记录',async () => {
		await edit('clear','');
		Kit.notice('统计已清空，将从当前计数继续累计。');
	},{disabled:!writable,kind:'danger',confirm:{message:'清除所有卡槽的每日记录、账期历史和校准量。',acceptLabel:'清空记录'}});

	const element = E('div', {class:'c8-form'}, [
		stats,
		Kit.card('流量套餐', [
			field('套餐名称', name),
			field('每日提醒额度（MiB）', daily),
			field('周期提醒额度（MiB）', quota),
			E('p',{class:'c8-muted'},'常用周期额度'), quotaPresets,
			field('每月结算日（1–31，短月取月底）', day),
			E('div', {class:'c8-controls'}, apply)
		], '额度填 0 关闭对应限制。'),
		Kit.card('计量与限额',[
			field('计量方向',mode),field('用量预警（%）',warn),
			field('达到每日额度时暂停蜂窝数据',dailyCut),field('达到周期额度时暂停蜂窝数据',cycleCut),
			E('div',{class:'c8-controls'},policyApply)
		]),
		Kit.card('用量校准',[
			field('本期已计费用量（GiB）',corrected),
			E('div',{class:'c8-controls'},[calibrate,clear])
		],'按运营商账单校准当前账期和计量方向。每日、分卡和原始收发记录仍按接口计数。')
	]);
	return {element, refresh(data) {
		refresh(data);
		if (!policyDirty && !dirty) showPolicy();
	}};
}

return baseclass.extend({page});
