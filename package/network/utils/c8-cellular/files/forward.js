'use strict';
'require view';
'require c8cell.dashboard as C';
'require cellular.ui-kit as Kit';

const html = Kit.html, $ = Kit.$, $$ = Kit.$$;
// Body presets. The backend never returns the address, so the service is recognised by its body; WeCom and DingTalk
// share one body and therefore one entry.
const services = [
	['feishu','飞书','json','{"msg_type":"text","content":{"text":"{message}"}}','code=0'],
	['wecom','企业微信 / 钉钉','json','{"msgtype":"text","text":{"content":"{message}"}}','errcode=0'],
	['bark','Bark','json','{"title":"{sender}","body":"{message}","group":"C8-660"}','code=200'],
	['pushplus','PushPlus','json','{"token":"{secret}","title":"{sender}","content":"{message}","template":"txt"}','code=200'],
	['serverchan','Server 酱','form','title={sender}&desp={message}','code=0'],
	['custom','自定义']
];
const channels = {webhook:'Webhook', email:'邮箱', telegram:'Telegram', sms:'手机短信'};
const switches = {webhook:'webhook_on', email:'email', telegram:'telegram', sms:'sms'};
const tokens = [['{text}','正文'],['{sender}','号码'],['{time}','时间'],['{sim}','卡槽'],['{device}','设备名']];
const secrets = ['password','bot','secret','headers'];
const defaults = {template:'{text}\n-- {sender}, {time} ({device})', allow:'', deny:'', keywords:'', fmt:'json', body:'', expect:'', timeout:10,
	webhook_on:true, telegram:false, email:false, sms:false, chat:'', host:'', port:587, tls:'starttls', user:'', sender:'', recipient:'', phone:''};
const lines = text => (text || '').split('\n').map(s => s.trim()).filter(Boolean);
const sample = {text:'【云盘】验证码 482913，5 分钟内有效，请勿告诉他人。', sender:'106980095188', time:'10-25 17:05', sim:'外置 SIM', device:'C8-660'};

return view.extend(Object.assign({
	load() {
		return Promise.all([C.read('extrasStatus'), Kit.writable() ? C.read('forwardSettings') : {}, C.pollInterval(), Kit.styles()]);
	},
	render([extra, forward, seconds]) {
		let cfg = extra.settings || {}, options = {...defaults, ...forward};
		// Channel details need the write role. Until they were read once, saving would replace them with defaults.
		let readable = Kit.writable() && !forward.error && !extra.error, edits = 0;
		const service = () => services.find(([, , fmt, body]) => body && body === options.body && fmt === options.fmt)?.[1];
		const ready = {
			webhook:() => !!cfg.webhook_configured,
			email:() => !!(options.host && options.recipient),
			telegram:() => !!(options.bot_set && options.chat),
			sms:() => !!options.phone
		};
		const enabled = key => ready[key]() && !!options[switches[key]];
		const label = key => key === 'webhook' ? service() || 'Webhook' : channels[key];
		// Chinese and Latin names mix in one sentence; set the Latin ones off with a space.
		const apart = name => (/^[A-Za-z]/.test(name) ? ' ' : '') + name + (/[A-Za-z]$/.test(name) ? ' ' : '');
		const list = names => (names.length < 2 ? names.map(apart).join('') : names.slice(0, -1).join('、') + '和' + apart(names[names.length - 1])).trimEnd();
		const detail = {
			webhook:() => ready.webhook() ? service() || '自定义请求' : '还没设置',
			email:() => ready.email() ? options.recipient : '还没设置',
			telegram:() => ready.telegram() ? options.chat : '还没设置',
			sms:() => ready.sms() ? options.phone + '，每条都要短信费' : '还没设置，每条都要短信费'
		};

		const root = Kit.view(html`${Kit.head('短信')}${C.smsTabs('cellular/sms/forward')}
			<section class="say"><div data-say aria-live="polite"></div>${Kit.toggle('转发新短信', cfg.notify_enabled, html`data-on`)}</section>
			<div class="two fwd" style="margin-top:4px"><section><div class="sec-title"><h2>发到哪里</h2><button type="button" class="btn quiet" data-w data-do="test">发一条测试</button></div><ul class="ways" data-ways></ul></section>
			<section class="how"><div class="sec-title"><h2>怎么发</h2></div><ul class="rows" style="margin-top:12px" data-how></ul></section>
			<section class="sent"><div class="sec-title"><h2>发送记录</h2><button type="button" class="btn quiet" data-w data-do="clear">清空</button></div><ul class="log" data-log></ul><button type="button" class="btn quiet all" data-do="more">看全部记录</button></section></div>`,
			{test, clear, rules, template, more(button) { Kit.cls($('.cu-log', root), 'full', true); button.hidden = true; }, edit(button) { editors[button.dataset.way](); }});
		$('[data-on]', root).after('转发新短信');

		/* ---------- saving: one call carries every setting ---------- */
		async function save(change = {}, more = {}) {
			if (!readable) throw new Error('还没读到路由器上的设置，稍等再试');
			edits++;
			const {webhook = '', clear = [], ...patch} = more;
			const base = {...cfg, ...change}, next = {...options, ...patch};
			const body = {};
			for (const key of Object.keys(defaults)) body[key] = next[key];
			for (const key of secrets) body[key] = patch[key] || '';
			body.clear = clear;
			const dropped = clear.includes('webhook');
			body.clear = clear.filter(key => key !== 'webhook');
			const reply = await C.call('saveNotifications', !!base.notify_enabled, webhook, dropped, !!base.notify_network, !!base.notify_quota, body).finally(() => { edits++; });
			const {forward:saved, ...settings} = reply;
			cfg = {...cfg, ...change, ...settings};
			options = {...defaults, ...next, ...saved};
			for (const key of secrets) delete options[key];
			show();
		}

		function log() {
			const rows = (extra.delivery_log || []).slice().reverse(), groups = [];
			for (const row of rows) {
				const minute = Math.floor(row.time / 60), last = groups[groups.length - 1];
				const text = row.target === 'rules' ? '按规则没有转发' : null, name = label(row.target || 'webhook');
				if (!text && last && last.minute === minute && last.event === row.event && !last.text && !last.parts.some(p => p[0] === name)) last.parts.push([name, row.result]);
				else groups.push({minute, time:row.time, event:row.event, text, parts:text ? [] : [[name, row.result]]});
			}
			return groups;
		}
		function outcome(group) {
			if (group.text) return group.text;
			const by = new Map();
			for (const [name, result] of group.parts) by.set(result, [...(by.get(result) || []), name]);
			return [...by].map(([result, names]) => names.join('、') + result).join('，');
		}
		function show() {
			const groups = log(), on = Object.keys(channels).filter(enabled), notify = extra.notify || {};
			const waiting = [notify.pending_sms ? notify.pending_sms + ' 条短信' : '', notify.pending_events ? notify.pending_events + ' 条提醒' : ''].filter(Boolean).join('、');
			const last = groups.find(g => g.event !== 'test' && !g.text);
			Kit.paint($('[data-say]', root), !cfg.notify_enabled ? html`<h2>现在不转发，新短信只留在收件箱</h2><p>${!Kit.writable() ? '要改动，请用管理员账号登录。' : on.length ? '打开后，从那一刻起收到的短信才会转发。' : '先设置要发到哪里，再打开转发。'}</p>` :
				html`<h2>${!readable ? '新短信会转发出去' : on.length ? '新短信会发到' + list(on.map(label)) : '还没有设置发到哪里'}</h2><p>${last ? '最近一条 ' + C.when(last.time) + '，' + outcome(last) + '。' : '还没有转发过。'}${waiting ? '还有 ' + waiting + '在等着发出。' : ''}发不出去会自动重试，最多 10 次。</p>`);
			$('[data-on]', root).checked = !!cfg.notify_enabled;
			Kit.paint($('[data-ways]', root), Object.entries(channels).map(([key, name]) => {
				const set = ready[key](), result = groups.find(g => g.parts.some(p => p[0] === label(key))), entry = result?.parts.find(p => p[0] === label(key));
				return html`<li><div><b>${name}</b><p>${readable || key === 'webhook' && !set && !extra.error ? detail[key]() : !Kit.writable() ? '只读账号看不到这项设置' : '暂时读不到，会自动重试'}</p></div>${set && entry ? /已送达/.test(entry[1]) ? html`<span class="ok-dot">${Kit.icons.check}${C.when(result.time)} ${entry[1]}</span>` : html`<span class="bad-dot">${C.when(result.time)} ${entry[1]}</span>` : ''}
					<button type="button" class="btn${set ? ' quiet' : ''}" data-w data-do="edit" data-way="${key}" data-keep="edit-${key}"${readable ? '' : html` disabled`}>${set ? '修改' : '设置'}</button>${set ? Kit.toggle('通过' + name + '转发', options[switches[key]], html`data-way="${key}" data-keep="way-${key}"`) : ''}</li>`;
			}));
			const allow = lines(options.allow), deny = lines(options.deny), words = lines(options.keywords);
			const rule = [allow.length ? '只转发 ' + allow.join('、') : '', deny.length ? '除了 ' + deny.map(C.senderName).join('、') : '', words.length ? '正文要有 ' + words.join(' 或 ') : ''].filter(Boolean);
			const hidden = Kit.writable() ? '暂时读不到，会自动重试' : '只读账号看不到这项设置';
			const used = tokens.filter(([token]) => options.template.includes(token)).map(([, name]) => name).join('、');
			Kit.paint($('[data-how]', root), html`${Kit.row('转发哪些短信', !readable ? hidden : rule.length ? rule.join('，') + (allow.length || words.length ? '' : '，都转发') : '全部转发', html`<button type="button" class="btn" data-w data-do="rules" data-keep="rules"${readable ? '' : html` disabled`}>修改</button>`)}
				${Kit.row('转发后的样子', readable ? used || '固定文字' : hidden, html`<button type="button" class="btn" data-w data-do="template" data-keep="template"${readable ? '' : html` disabled`}>修改</button>`)}
				${Kit.row('断网和恢复时也提醒', cfg.webhook_configured ? '只通过 Webhook 发，恢复上网后送出' : '要先设置 Webhook', Kit.toggle('断网和恢复时也提醒', cfg.notify_network, html`data-alert="notify_network" data-keep="net"${cfg.webhook_configured ? '' : html` disabled`}`))}
				${Kit.row('流量快用完时也提醒', cfg.webhook_configured ? html`只通过 Webhook 发，用到多少在<a href="${C.url('cellular/traffic/plan')}">套餐与限额</a>里设` : '要先设置 Webhook', Kit.toggle('流量快用完时也提醒', cfg.notify_quota, html`data-alert="notify_quota" data-keep="quota"${cfg.webhook_configured ? '' : html` disabled`}`))}`);
			Kit.paint($('[data-log]', root), groups.length ? groups.slice(0, 30).map(g => html`<li><time>${C.when(g.time)}</time><div><b>${g.event === 'test' ? '测试' : g.event === 'sms' ? '短信' : '提醒'}</b><p>${outcome(g)}</p></div></li>`) : html`<li><p>还没有记录</p></li>`);
			Kit.cls($('.cu-all', root), 'gone', groups.length <= 2);
		}
		root.addEventListener('change', event => {
			const node = event.target;
			if (node.type !== 'checkbox' || node.closest('dialog')) return;
			const {way, alert} = node.dataset, value = node.checked;
			Kit.run(node, async () => {
				if (way) await save({}, {[switches[way]]:value});
				else await save({[alert || 'notify_enabled']:value});
				Kit.toast('已保存');
			}, error => { node.checked = !value; Kit.toast(Kit.message(error), true); });
		});

		/* ---------- editors ---------- */
		const saved = on => on ? '已保存，留空则保留' : '';
		const input = (name, value, attrs) => html`<input data-w data-f="${name}" value="${value ?? ''}" ${attrs || ''}>`;
		const password = (name, on) => html`<input data-w data-f="${name}" type="password" autocomplete="new-password" placeholder="${saved(on)}">`;
		const collect = node => Object.fromEntries($$('[data-f]', node).map(n => [n.dataset.f, n.type === 'password' ? n.value : n.value.trim()]));
		// Dropping credentials also stops everything that depends on them; the backend refuses half-configured states.
		function forget(key, title, notes, clear) {
			return () => Kit.ask(title + '？', ['会从 C8 上删掉，' + notes() + '要再用就重新填。'], '清除', true, async () => {
				const rest = Object.keys(channels).filter(k => k !== key && enabled(k)).length;
				const change = key === 'webhook' ? {notify_network:false, notify_quota:false} : {};
				if (!rest) change.notify_enabled = false;
				await save(change, {[switches[key]]:false, clear});
				Kit.toast('已清除');
			});
		}
		const editors = {
			webhook() {
				const current = services.find(([, , fmt, body]) => body && body === options.body && fmt === options.fmt)?.[0] || (options.body || cfg.webhook_configured ? 'custom' : 'feishu');
				Kit.sheet({title:'Webhook', extra:cfg.webhook_configured && ['清除地址和密钥', forget('webhook', '清除地址和密钥', () => {
					const more = [cfg.notify_network && '断网提醒', cfg.notify_quota && '流量提醒'].filter(Boolean);
					return 'Webhook 转发' + (more.length ? '、' + more.join('、') : '') + '会一起停用。';
				}, ['webhook','secret','headers'])], body:html`<div class="field"><span>服务</span>${Kit.picks('服务', services.map(([v, t]) => [v, t]), current, html`data-service`)}</div>
					${Kit.field('地址', html`<input data-w data-f="webhook" type="url" autocapitalize="off" spellcheck="false" placeholder="${saved(cfg.webhook_configured) || 'https://…'}">`, '只支持 https，保存后页面读不回来')}
					<div class="field" data-token hidden>${Kit.field('PushPlus token', password('secret', options.secret_set))}</div>
					<details class="more"><summary>请求细节</summary><div class="fields" style="padding-top:14px">${Kit.field('格式', html`<select data-w data-f="fmt">${Kit.options([['json','JSON'],['form','URL 编码表单'],['text','纯文本']], options.fmt)}</select>`)}
					${Kit.field('正文', html`<textarea data-w data-f="body" rows="3" spellcheck="false" placeholder="留空则发送完整的 JSON 数据">${options.body}</textarea>`)}
					<div class="pair" style="width:100%">${Kit.field('成功标志', input('expect', options.expect, html`placeholder="字段=值"`))}${Kit.field('超时（秒）', input('timeout', options.timeout, html`inputmode="numeric"`))}</div>
					${Kit.field('附加请求头', html`<textarea data-w data-f="headers" rows="2" spellcheck="false" placeholder="${options.headers_set ? '已保存，留空则保留' : '名称: 值，每行一个'}"></textarea>`)}
					<div data-secret>${Kit.field('正文密钥', html`<input data-w data-f="secret2" type="password" autocomplete="new-password" placeholder="${saved(options.secret_set) || '正文里用 {secret} 引用'}">`)}</div></div></details>`,
				mount(node) {
					const group = $('[data-service]', node), sync = () => {
						const push = Kit.chosen(group) === 'pushplus';
						$('[data-token]', node).hidden = !push;
						$('[data-secret]', node).hidden = push;
					};
					group.addEventListener('choose', event => {
						const [, , fmt, body, expect] = services.find(([v]) => v === event.detail.value);
						if (body) { $('[data-f="fmt"]', node).value = fmt; $('[data-f="body"]', node).value = body; $('[data-f="expect"]', node).value = expect; }
						else $('details', node).open = true;
						sync();
					});
					// A fresh setup starts from the preselected service.
					if (current !== 'custom' && !options.body) group.dispatchEvent(new CustomEvent('choose', {detail:{value:current}}));
					sync();
				},
				async onOk(node) {
					const {webhook, secret, secret2, timeout, ...rest} = collect(node);
					if (webhook && !/^https:\/\/\S+$/.test(webhook)) throw new Error('地址要以 https:// 开头');
					if (!webhook && !cfg.webhook_configured) throw new Error('先填 Webhook 地址');
					// The router drops credentials that belonged to the old address.
					const lost = webhook && !node.warned ? [options.secret_set && !secret && !secret2 && '密钥', options.headers_set && !rest.headers && '附加请求头'].filter(Boolean) : [];
					if (lost.length) { node.warned = true; throw new Error('换了地址，原来的' + lost.join('和') + '会清掉。还要用就重新填，不用就再点一次保存'); }
					if (!/^\d+$/.test(timeout) || timeout < 1 || timeout > 120) throw new Error('超时要填 1 到 120 的整数');
					await save({}, {...rest, timeout:Number(timeout), secret:secret || secret2, webhook, webhook_on:cfg.webhook_configured ? options.webhook_on : true});
					Kit.toast('Webhook 已保存');
				}});
			},
			email() {
				Kit.sheet({title:'邮箱', extra:options.password_set && ['清除密码', forget('email', '清除密码', () => '邮箱转发会停用。', ['password'])], ok:ready.email() ? '保存' : '保存并启用',
				body:html`<div class="pair">${Kit.field('SMTP 服务器', input('host', options.host, html`placeholder="smtp.example.com" autocapitalize="off" spellcheck="false"`))}${Kit.field('端口', input('port', options.port, html`inputmode="numeric"`))}</div>
					<div class="field"><span>加密</span><div>${Kit.seg('加密', [['starttls','STARTTLS'],['tls','TLS']], options.tls, html`data-tls`)}</div></div>
					<div class="pair">${Kit.field('登录用户名', input('user', options.user, html`autocomplete="off" autocapitalize="off"`))}${Kit.field('密码', password('password', options.password_set))}
					${Kit.field('发件邮箱', input('sender', options.sender, html`type="email"`))}${Kit.field('收件邮箱', input('recipient', options.recipient, html`type="email"`))}</div>`,
				async onOk(node) {
					const {port, ...rest} = collect(node);
					if (!rest.host || !rest.sender || !rest.recipient) throw new Error('服务器、发件邮箱和收件邮箱都要填');
					if (options.password_set && !rest.password && rest.user && (rest.host !== options.host || rest.user !== options.user)) throw new Error('换了服务器或用户名，密码要重新填');
					if (!/^\d+$/.test(port) || port < 1 || port > 65535) throw new Error('端口要填 1 到 65535 的整数');
					await save({}, {...rest, port:Number(port), tls:Kit.chosen($('[data-tls]', node)), email:ready.email() ? options.email : true});
					Kit.toast('邮箱已保存');
				}});
			},
			telegram() {
				Kit.sheet({title:'Telegram', extra:options.bot_set && ['清除 token', forget('telegram', '清除 token', () => 'Telegram 转发会停用。', ['bot'])], ok:ready.telegram() ? '保存' : '保存并启用',
				body:html`${Kit.field('Bot token', password('bot', options.bot_set))}${Kit.field('发给谁', input('chat', options.chat, html`placeholder="Chat ID 或 @频道" autocapitalize="off"`))}`,
				async onOk(node) {
					const values = collect(node);
					if (!values.bot && !options.bot_set || !values.chat) throw new Error('Bot token 和发给谁都要填');
					await save({}, {...values, telegram:ready.telegram() ? options.telegram : true});
					Kit.toast('Telegram 已保存');
				}});
			},
			sms() {
				Kit.sheet({title:'转发到手机', ok:ready.sms() ? '保存' : '保存并启用', body:html`${Kit.field('收件手机号', input('phone', options.phone, html`type="tel" placeholder="例如 13800138000"`))}<p>用收到短信的那张卡发出，每条都可能收费。内容太长会截成一条。</p>`,
				async onOk(node) {
					const phone = collect(node).phone.replace(/[\s-]/g, '');
					if (phone && !/^\+?\d{3,15}$/.test(phone)) throw new Error('手机号不对');
					await save({}, {phone, sms:!!phone && (ready.sms() ? options.sms : true)});
					Kit.toast(phone ? '手机号已保存' : '已停用手机转发');
				}});
			}
		};
		function rules() {
			const area = (name, title, hint) => Kit.field(title, html`<textarea data-w data-f="${name}" rows="2" placeholder="${hint || ''}">${options[name]}</textarea>`);
			Kit.sheet({title:'转发哪些短信', body:html`${area('deny', '忽略这些号码', '例如 10010')}${area('allow', '只转发这些号码', '例如 1069*')}${area('keywords', '正文里要有这些词之一', '例如 验证码')}<p>每行一个，号码末尾加 * 可以匹配一段。都留空就全部转发。</p>`,
				async onOk(node) { await save({}, collect(node)); Kit.toast('已保存'); }});
		}
		function template() {
			Kit.sheet({title:'转发后的样子', body:html`<div class="field"><span id="c8-tpl">消息模板</span><textarea data-w data-f="template" rows="3" aria-labelledby="c8-tpl">${options.template}</textarea>
				<div class="tokens" role="group" aria-label="插入">${tokens.map(([token, name]) => html`<button type="button" data-w data-token="${token}">+ ${name}</button>`)}</div></div><div class="preview"><div class="bub" data-preview></div></div>`,
				mount(node) {
					const text = $('[data-f]', node), draw = () => { $('[data-preview]', node).textContent = text.value.replace(/\{(\w+)\}/g, (all, key) => sample[key] ?? all) || '模板是空的'; };
					text.addEventListener('input', draw);
					for (const button of $$('[data-token]', node)) button.onclick = () => {
						text.setRangeText(button.dataset.token, text.selectionStart, text.selectionEnd, 'end');
						text.focus();
						draw();
					};
					draw();
				},
				async onOk(node) { await save({}, {template:$('[data-f]', node).value}); Kit.toast('已保存'); }});
		}
		function test() {
			const on = Object.keys(channels).filter(enabled);
			if (!on.length) { Kit.toast('先设置并打开至少一个渠道', true); return; }
			Kit.ask('发一条测试消息？', '会发到已启用的' + list(on.map(label)) + '，用的是已保存的设置。' + (on.includes('sms') ? '手机短信会收费。' : ''), '发送', false, async () => {
				Kit.toast((await C.call('queueForwardTest')).message || '已排队');
				window.setTimeout(refresh, 4000);
			});
		}
		function clear() {
			Kit.ask('清空发送记录？', '还没发出去的短信会继续发。', '清空', true, async () => {
				await C.call('clearForwardLog');
				await refresh();
			});
		}
		async function refresh() {
			const before = edits, next = await C.call('extrasStatus');
			if (Kit.writable() && !readable) {
				options = {...defaults, ...await C.call('forwardSettings')};
				readable = true;
			}
			if (before !== edits) return;       // a save overtook this read
			extra = next;
			cfg = {...cfg, ...next.settings};
			show();
		}
		show();
		C.every(seconds, root, refresh);
		return root;
	}
}, C.nobuttons));
