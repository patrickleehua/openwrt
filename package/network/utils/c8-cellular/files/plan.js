'use strict';
'require view';
'require c8cell.dashboard as C';
'require cellular.ui-kit as Kit';

const html = Kit.html, $ = Kit.$;
const GIB = 1024, MAX = 2147483647 / GIB;       // the backend counts in MiB
const shown = mib => String(+((mib || 0) / GIB).toFixed(3));
const usual = [50, 100, 200, 300];

return view.extend(Object.assign({
	load() { return Promise.all([C.read('extrasStatus'), Kit.styles()]); },
	render([extra]) {
		let plan = {name:'', daily_quota_mib:0, quota_mib:0, cycle_day:1, mode:'total', warn:90, daily_cut:false, cycle_cut:false, ...extra.traffic_plan};
		let cfg = extra.settings || {}, loaded = !!extra.traffic_plan;
		const unit = (name, value, suffix, attrs) => html`<span class="with-unit"><input data-w data-f="${name}" value="${value}" ${attrs || html`inputmode="numeric"`}>${suffix}</span>`;
		const root = Kit.view(html`${Kit.head('流量')}${C.trafficTabs('cellular/traffic/plan')}${extra.error ? html`<div class="notice" role="status">读不到现在的设置：${extra.error}</div>` : ''}
			<section class="set"><div><h2>套餐</h2><p>额度填 0 就是不限。</p></div><div class="fields">
				${Kit.field('名称（选填）', html`<input data-w data-f="name" value="${plan.name}" maxlength="48" style="max-width:300px">`, null, true)}
				<div class="field full"><label for="c8-quota" style="font-weight:500">每期额度</label><span class="with-unit"><input id="c8-quota" data-w data-f="quota" inputmode="decimal" value="${shown(plan.quota_mib)}">GiB</span>${Kit.picks('常用额度', usual.map(n => [String(n), String(n)]), shown(plan.quota_mib), html`data-usual`)}</div>
				${Kit.field('每天额度', unit('daily', shown(plan.daily_quota_mib), 'GiB', html`inputmode="decimal"`))}
				${Kit.field('每月几号重新计', unit('day', plan.cycle_day, '日'), '短的月份按月底算')}</div></section>
			<section class="set"><div><h2>快用完时</h2></div><div class="fields">
				${Kit.field('用到多少先提醒', unit('warn', plan.warn, '%'))}<div class="field full" data-alert></div>
				${Kit.check('一期用完就暂停蜂窝数据', plan.cycle_cut, html`data-f="cycle_cut"`)}${Kit.check('一天用完就暂停到第二天', plan.daily_cut, html`data-f="daily_cut"`)}
				<div class="field full"><small>暂停的只是蜂窝，有线和局域网照常。提高额度或关掉这里就会恢复</small></div></div></section>
			<section class="set"><div><h2>和运营商对账</h2><p>C8 按自己的网口计数，和账单可能差一点。</p></div><div class="fields">
				<div class="field full"><span>哪些算流量</span><div>${Kit.seg('哪些算流量', [['total','下载加上传'],['rx','只算下载'],['tx','只算上传']], plan.mode, html`data-mode`)}</div></div>
				<div class="field full"><label for="c8-fix" style="font-weight:500">运营商说这期用了</label><span class="with-unit"><input id="c8-fix" data-w inputmode="decimal">GiB <button type="button" class="btn" data-w data-do="calibrate">按这个校准</button></span><small data-now></small></div>
				<div class="full"><button type="button" class="btn danger" style="margin-left:-16px" data-w data-do="wipe">清空全部流量记录</button></div></div></section>${Kit.savebar}`,
			{save, undo, calibrate, wipe, alert:turnOn});
		const f = name => $('[data-f="' + name + '"]', root), picks = $('[data-usual]', root), mode = $('[data-mode]', root);
		const read = () => [f('name').value.trim(), f('quota').value.trim(), f('daily').value.trim(), f('day').value.trim(), f('warn').value.trim(), f('cycle_cut').checked, f('daily_cut').checked, Kit.chosen(mode)];
		const form = Kit.track(root, read);

		function fill() {
			f('name').value = plan.name;
			f('quota').value = shown(plan.quota_mib);
			f('daily').value = shown(plan.daily_quota_mib);
			f('day').value = plan.cycle_day;
			f('warn').value = plan.warn;
			f('cycle_cut').checked = !!plan.cycle_cut;
			f('daily_cut').checked = !!plan.daily_cut;
			Kit.choose(mode, plan.mode);
			Kit.choose(picks, f('quota').value);
			form.reset();
		}
		function undo() { fill(); }
		f('quota').addEventListener('input', () => Kit.choose(picks, f('quota').value.trim()));
		picks.addEventListener('choose', event => { f('quota').value = event.detail.value; });

		async function save() {
			if (!loaded) { await refresh(); if (!loaded) throw new Error(C.unread); throw new Error('刚读到现在的设置，核对后再保存'); }
			const name = f('name').value.trim(), quota = Math.round(Kit.number(f('quota'), '每期额度', 0, MAX, true) * GIB), daily = Math.round(Kit.number(f('daily'), '每天额度', 0, MAX, true) * GIB);
			const day = Kit.number(f('day'), '每月几号', 1, 31), warn = Kit.number(f('warn'), '提醒比例', 1, 100);
			const cycleCut = f('cycle_cut').checked, dailyCut = f('daily_cut').checked;
			if (cycleCut && !quota) throw new Error('先设每期额度，才能用完暂停');
			if (dailyCut && !daily) throw new Error('先设每天额度，才能用完暂停');
			const job = async () => {
				// Two calls: the plan first, so a new limit is known before the switch that enforces it.
				if ([name, daily, quota, day].some((v, i) => v !== [plan.name, plan.daily_quota_mib, plan.quota_mib, plan.cycle_day][i]))
					plan = {...plan, ...(await C.call('saveTrafficPlan', name, daily, quota, day)).plan};
				plan = {...plan, ...await C.call('saveTrafficPolicy', Kit.chosen(mode), warn, dailyCut, cycleCut)};
				fill();
				Kit.toast('已保存');
				refresh();
			};
			if (cycleCut && !plan.cycle_cut || dailyCut && !plan.daily_cut)
				await Kit.ask('用完就暂停蜂窝数据？', '到了额度会断开蜂窝，没有接有线时就上不了网。到下一期、提高额度或关掉这里会自动恢复。', '保存', false, job);
			else await job();
		}
		function showAlert() {
			Kit.paint($('[data-alert]', root), cfg.notify_quota ? html`<span><span class="ok-dot">${Kit.icons.check}到量会通过 Webhook 提醒</span></span>` :
				html`<div class="notice" style="margin:0"><span>${cfg.webhook_configured ? '提醒现在没开，到量不会通知' : '提醒要先设置 Webhook'}</span>${cfg.webhook_configured ? html`<button type="button" class="btn" data-w data-do="alert">打开提醒</button>` : html`<a class="btn" href="${C.url('cellular/sms/forward')}">去设置</a>`}</div>`);
			const usage = extra.usage || {};
			$('[data-now]', root).textContent = usage.used != null ? 'C8 现在记的是 ' + C.bytes(usage.used) : '';
		}
		async function turnOn() {
			// Every notification setting is saved together, so start from what the router holds now.
			const [status, forward] = await Promise.all([C.call('extrasStatus'), C.call('forwardSettings')]);
			const now = status.settings, body = Object.fromEntries(Object.entries(forward).filter(([k]) => !k.endsWith('_set')));
			cfg = {...cfg, ...await C.call('saveNotifications', !!now.notify_enabled, '', false, !!now.notify_network, true, {...body, clear:[]})};
			showAlert();
			Kit.toast('提醒已打开');
		}
		async function edit(operation, amount) {
			const usage = (await C.call('extrasStatus')).usage;
			if (!usage?.cycle_start) throw new Error('还没有统计到流量，稍后再试');
			extra = {...extra, usage:(await C.call('editTrafficUsage', operation, amount, usage.cycle_start, usage.mode || 'total')).usage};
			showAlert();
		}
		async function calibrate() {
			const node = $('#c8-fix', root), amount = Kit.number(node, '用量', 0, 1000000, true);
			await edit('calibrate', String(Math.round(amount * 1073741824)));
			node.value = '';
			Kit.toast('本期已校准为 ' + amount + ' GiB');
		}
		function wipe() {
			Kit.ask('清空全部流量记录？', '所有卡的每日记录、往期和校准都会删掉，不能恢复。套餐设置不变。', '清空', true, async () => {
				await edit('clear', '');
				Kit.toast('已清空，从现在开始重新计');
			});
		}
		async function refresh() {
			extra = await C.call('extrasStatus');
			cfg = extra.settings || cfg;
			if (!loaded && extra.traffic_plan) { loaded = true; plan = {...plan, ...extra.traffic_plan}; fill(); }
			showAlert();
		}
		showAlert();
		return root;
	}
}, C.nobuttons));
