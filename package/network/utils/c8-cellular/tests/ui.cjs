/* Run with Node 20+, playwright-core and Chromium. C8_LUCI_FEED selects the
 * exact checkout referenced by feeds.conf.default. Only ubus is simulated.
 * All browser requests are intercepted. No router or internet connection.
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const deps = path.join(os.tmpdir(),'c8-luci-qa');
const {chromium} = require(require.resolve('playwright-core',{paths:[__dirname,deps]}));
const feed = process.env.C8_LUCI_FEED || path.join(deps,'luci-feed');
const resources = path.join(feed,'modules/luci-base/htdocs/luci-static/resources');
const theme = path.join(feed,'themes/luci-theme-bootstrap/htdocs/luci-static/bootstrap');
const pkg = path.resolve(__dirname,'../files');
const menu = JSON.parse(fs.readFileSync(path.join(pkg,'menu.json'),'utf8'));
const aurora = process.env.C8_AURORA;
const installed = {'c8cell/pages.js':'view.js','view/c8cell_home.js':'overview.js','c8cell/home.css':'home.css',
	'view/c8cell_at.js':'at.js','c8cell/at.css':'at.css',
	'view/c8cell_ttl.js':'ttl.js','c8cell/traffic.js':'traffic.js','c8cell/adapter.js':'adapter.js',
	'view/c8cell_optimizer.js':'optimizer.js','view/c8cell_placement.js':'placement.js','c8cell/optimizer.css':'optimizer.css',
	'c8cell/dashboard.js':'common.js','c8cell/dashboard.css':'c8cell.css',
	'cellular/ui-kit.js':'ui-kit.js','cellular/ui-kit.css':'ui-kit.css'};
const schema = JSON.parse(fs.readFileSync(path.join(pkg,'rpc'),'utf8').match(/<<'JSON'\r?\n([\s\S]+?)\r?\nJSON\b/)[1]);
const access = JSON.parse(fs.readFileSync(path.join(pkg,'acl.json'),'utf8'))['c8-cellular'];
const read = access.read.ubus['c8.cellular'], write = access.write.ubus['c8.cellular'];
assert.deepEqual([...read,...write].sort(),Object.keys(schema).sort());

function documentHTML(readonly, viewName = 'c8cell_dashboard', route = 'admin/network/c8cell') {
	const env = { media:'/theme',resource:'/assets',scriptname:'/cgi-bin/luci',documentroot:'/www',
		dispatchpath:[],requestpath:route.split('/'),ubuspath:'/ubus/',
		sessionid:'fixture',nodespec:{satisfied:true,readonly},pollinterval:60,token:'fixture' };
	return '<!doctype html><html data-darkmode="'+(process.env.C8_DARK === '1')+'"><head><meta name="viewport" content="width=device-width,initial-scale=1">'+
		(aurora ? '<link rel="stylesheet" href="/theme/main.css">' : '<link rel="stylesheet" href="/theme/cascade.css"><link rel="stylesheet" href="/theme/mobile.css">')+
		'<script src="/assets/cbi.js"></script><script src="/assets/luci.js"></script>'+
		'<script>window.L=new LuCI('+JSON.stringify(env)+');</script></head>'+
		'<body><div id="maincontent"><div id="view"></div></div><script>L.require("view.'+viewName+'");</script></body></html>';
}
function fixture(readonly) {
	const state = {called:[], faults:{}, invalid:[], redial:{state:'idle'}, messages:[{index:0,token:'test-token',number:'10010',date:'2026-11-29',
		message:'<img src=x onerror="window.injected=true">'}], job:null, scan:{state:'idle'},
		nat6:{enabled:readonly,active:readonly,device:readonly ? 'wwan0' : '',reason:''}};
	const sim = {slot:'external',internal_count:1,auto_switch:false,quota_mib:512,cycle_day:1,
		profiles:{external:{apn:'test.example',pdp:'ipv4v6'},internal1:{apn:'card1.example',pdp:'ip'},internal2:{apn:'',pdp:'ipv6'}}};
	const status = {observed:Math.floor(Date.now()/1000),active:'external',sim:'SIM PIN',configured_slots:['external','internal1'],slot_states:{external:{sim:'SIM PIN',observed:1}},
		selector_available:true,up:true,uptime:45,enabled:true,technology:'NR5G-SA',
		ipv4:['192.0.2.1'],ipv6:['2001:db8::1'],qos:{kind:readonly ? 'QCI' : '5QI',source:readonly ? 'at' : 'nas',cid:1,value:9,dl_ambr_kbps:300000,ul_ambr_kbps:50000},signals:[{technology:'NR',pci:0,rsrp:-95}],operator:'46001',model:'RM520N-CN'};
	const report = {board:'nradio,c8-660'};
	const now = Math.floor(Date.now()/1000);
	const opt = {settings:{mode:'suggest',decision_minutes:5,min_dwell_minutes:45,gain_percent:15,quiet_hours:'',speedtest_url:'',
		speedtest_daily_mb:300,cloud_enabled:false,cloud_mode:'direct',cloud_url:'',cloud_token_configured:false,
		provider_protocol:'openai_chat_completions',provider_base_url:'',provider_model:'',provider_api_key_configured:false,
		provider_json_mode:'prompt',provider_effort:''},
		status:{observed:now,mode:'suggest',state:'学习中（只建议，不改设置）',config:{label:'自动选网',owner:null},
			trial:{target:'LTE 1850/37',previous:'自动选网',phase:'observe',elapsed:72,reason:'本时段历史质量高 18%'},
			serving:{label:'LTE 1850/35',tech:'LTE',band:3,rsrp:-95,rsrq:-11,sinr:10,ca:'B3'},kpi:{q:62.5,rtt50:31,rtt95:48,loss:0,raw_loss:33.3,targets:{'120.80.80.80':[3,0],'223.5.5.5':[3,3],'119.29.29.29':[3,3]},drops:0,n:96},
			policy:{source:'local'},cloud:{enabled:false,note:''},switches_today:0,pause_until:0,
			decision:{text:'保持 自动选网（质量 62 分）',t:now-120},candidates:[{label:'LTE 1850/36',q:80,hours:2,outages:0,current:false},
				{label:'LTE 1850/35',q:62,hours:9,outages:1,current:true},{label:'NR 627264/529',q:41,hours:1,outages:0,current:false}]},
		log:[{t:now-120,kind:'suggest',msg:'建议切换到 LTE 1850/36：历史质量更高'},{t:now-3600,kind:'action',msg:'试运行 LTE 1850/36 通过，保持锁定'},
			{t:now-7200,kind:'rollback',msg:'LTE 1850/37 丢包升高，已回退到自动选网'},{t:now-90000,kind:'info',msg:'优化服务已启动'}]};
	const insights = {
		analysis:{t:now-60,q_now:62.5,gain_required_pct:15,
			kpi:{sig:58.2,rtt50:31,rtt95:48,loss:0.2,drops:0,fault:0,dl:86.4,rsrp:-95,sinr:10,n:96},
			current:{label:'LTE 1850/35',history_q:61.8,history_hours:9},
			candidates:[{label:'LTE 1850/35',current:true,history_q:61.8,history_hours:9,outages:1,predicted_q:62.4,predicted_sd:3.1,p_better:null,visible_rsrp:-95},
				{label:'LTE 1850/36',current:false,history_q:80,history_hours:2,outages:0,predicted_q:76.2,predicted_sd:6.8,p_better:0.82,visible_rsrp:-97},
				{label:'NR 627264/529',current:false,history_q:41,history_hours:1,outages:0,predicted_q:55,predicted_sd:11.5,p_better:0.18,visible_rsrp:-104}],
			choice:{action:'switch',target_label:'LTE 1850/36',reason:'预测 76.2 分，比当前高 22%，超过 15% 门槛',source:'model',
				blocked:'只建议模式：不自动切换',confirmations:'2/3'},
			policy:{source:'local',version:null,explain:''}},
		model:{name:'jev',kind:'在线贝叶斯回归 + Thompson 采样',samples:1284,updated:now-300,residual_sd:4.37,
			features:[{name:'SINR',weight:0.62},{name:'RSRP',weight:0.41},{name:'本时段历史质量',weight:0.77},{name:'晚高峰时段',weight:-0.35},
				{name:'近 1 小时断网',weight:-0.58},{name:'5G SA',weight:0.12},{name:'小区负载估计',weight:-0.21}],
			explore:{today:1,budget:3}},
		exchanges:[{t:now-900,kind:'decide',mode:'direct',trigger:'定时决策',ok:true,latency_ms:1340,usage:{input:1180,output:164,cache_read:896},
			request:{v:1,hour:21,cells:[{id:'c:3f9a1b',current:true,hist_q:61.8},{id:'c:a07c42',hist_q:80}],kpi_15m:{q:62.5,rtt95:48,loss:0.2,sinr:10}},
			response:{ttl_min:120,slots:[{hours:'21-24',prefer:['c:a07c42']}],explain:'晚间 c:a07c42 历史更稳'},
			raw_text:'{"ttl_min":120,"slots":[{"hours":"21-24","prefer":["c:a07c42"]}],"explain":"晚间 c:a07c42 历史更稳"}',error:null},
			{t:now-4500,kind:'policy',mode:'direct',trigger:'策略过期',ok:false,latency_ms:20000,usage:null,
				request:{v:1,cells:[{id:'c:3f9a1b'}],kpi_15m:{q:58}},response:null,raw_text:null,error:'请求超时（20 秒）'}],
		wifi:{enabled:false,allow_dfs:false,radios:[
			{radio:'radio0',band:'2g',ifname:'phy0-ap0',configured:'auto',width:20,channel:6,clients:3,neighbors:14,last_scan:now-600,
				current:{channel:6,channels:[6],center:6,score:3.2,aps:7,busy:41,dfs:false,current:true},
				candidates:[{channel:1,channels:[1],center:1,score:0.4,aps:2,busy:12,dfs:false},{channel:11,channels:[11],center:11,score:1.1,aps:4,busy:20,dfs:false},
					{channel:6,channels:[6],center:6,score:3.2,aps:7,busy:41,dfs:false,current:true}],
				decision:{t:now-600,text:'建议换到信道 1：干扰低 88%'},last_change:null,error:null},
			{radio:'radio1',band:'5g',ifname:'phy1-ap0',configured:'36',width:80,channel:36,clients:5,neighbors:6,last_scan:now-600,fix_country:true,region_note:'无线国家码未设置',
				current:{channel:36,channels:[36,40,44,48],center:42,score:2.4,aps:3,busy:28,dfs:false,current:true},
				candidates:[{channel:149,channels:[149,153,157,161],center:155,score:0.8,aps:1,busy:9,dfs:false},
					{channel:52,channels:[52,56,60,64],center:58,score:1.5,aps:1,busy:14,dfs:true},
					{channel:36,channels:[36,40,44,48],center:42,score:2.4,aps:3,busy:28,dfs:false,current:true}],
				decision:{t:now-600,text:'建议换到信道 149（80 MHz）：干扰低 67%'},last_change:{t:now-86400,previous:'44',channel:'36'},error:null}]}};
	const wizard = {active:false,session:{},live:{},spots:[]};
	function placement(args) {
		if (args.action === 'start') Object.assign(wizard,{active:true,session:{until:Date.now()/1000+600}});
		if (args.action === 'stop') Object.assign(wizard,{active:false,session:{}});
		if (args.action === 'spot') {
			const spot = {label:args.label || '位置 1',score:66.5,rsrp:-92,sinr:12,sigma:1.2,verdict:'first',
				advice:'已记录起点。换一个位置静置 10 秒后再记录对比'};
			wizard.spots = [...wizard.spots,spot];
			return {...wizard,comparison:spot};
		}
		if (args.action === 'rotate_stop')
			return {...wizard,rotation:{ok:true,significant:true,best_deg:120,amplitude_db:4.2,advice:'最佳朝向：从起始位置沿你转动的方向转约 120°',samples:96,source:'time'}};
		return {...wizard};
	}
	const extras = {observed:Math.floor(Date.now()/1000),
		traffic_plan:{name:'现场测试套餐',daily_quota_mib:64,quota_mib:512,cycle_day:1},
		usage:{date:'2026-11-29',cycle_start:'2026-11-01',cycle_end:'2026-12-01',cycle_day:1,
			rx:2048,tx:1024,today:{rx:1024,tx:512},daily_quota_mib:64,quota_mib:512,
			daily:{'2026-11-28':{rx:1024,tx:512},'2026-11-29':{rx:1024,tx:512}},by_slot:{external:{rx:2048,tx:1024}}},
		settings:{probe:'1.1.1.1'},wan:{health:{}},notify:{}};
	function dispatch(msg) {
		let value = {}, code = 0;
		if (msg.method === 'call') {
			const [,object,method,args] = msg.params;
			if (object === 'c8.cellular') {
				try {
					assert.ok(schema[method],method);
					assert.deepEqual(Object.keys(args).sort(),Object.keys(schema[method]).filter(k => method !== 'optCommand' || k !== 'country' || k in args).sort(),method);
					for (const key of Object.keys(args)) assert.equal(typeof args[key],typeof schema[method][key],method+'.'+key);
				} catch(e) { state.invalid.push(e.message); code=2; }
				state.called.push([method,args]);
				if (readonly && !read.includes(method)) code = 6;
				else if (state.faults[method]) value = {error:state.faults[method]};
				else switch (method) {
				case 'status': value = status; break;
				case 'liveSignal':
					value = {state:state.radioState || 'registered', observed:state.fixedStamp || Math.floor(Date.now()/1000),
						signal:{technology:'NR5G-SA',operator:'46001',rsrp:-88,rsrq:-11,sinr:0,pci:660,channel:428910}};
					break;
				case 'dashboardSystem': value = {uptime:7200,memory:{MemTotal:256,MemAvailable:128},
					storage:{total:100,used:20},leases:[{host:'验收客户端',address:'192.0.2.30',mac:'02:00:00:00:00:30'}]}; break;
				case 'modemIdentity': value = {imei:'123456789012345'}; break;
				case 'linkCounters': {
					const tick = state.called.filter(([name]) => name === method).length;
					value = {device:'wwan0',ifindex:2,uptime:45+tick,sampled:tick,rx:tick*1024,tx:tick*512};
					break;
				}
				case 'settings': value = sim; break;
				case 'platformInfo': value = {board:'nradio,c8-660-64m',model:'RM520N-CN',firmware:'fixture',data_device:'wwan0',usb_driver:'qmi_wwan',usb_mode:'0',ims:'1,0'}; break;
				case 'adapterSettings': value = {at_port:'',ports:['/dev/ttyUSB2'],refresh_seconds:10}; break;
				case 'saveAdapter': value = args; break;
				case 'ttlStatus': value = {enabled:false,active:false,ttl:0,hop_limit:0}; break;
				case 'setTtl': value = {...args,active:args.enabled,device:'wwan0'}; break;
				case 'saveTrafficPlan': value = {plan:extras.traffic_plan = args}; break;
				case 'saveTrafficPolicy': Object.assign(extras.traffic_plan,args); value = args; break;
				case 'editTrafficUsage': value = {usage:{...extras.usage,used:Number(args.bytes)}}; break;
				case 'saveFailover': value = args; break;
				case 'forwardSettings': value = {bot_set:true,chat:'@example_old'}; break;
				case 'saveNotifications': value = {webhook_configured:false,forward:{bot_set:!args.forward.clear.includes('bot')}}; break;
			case 'atQuery': value = args.command === 'AT+CSQ' ? {output:'+CSQ: 31,99'} : {error:'仅支持页面列出的只读 AT 查询'}; break;
			case 'redial': value = state.redial = {state:'queued',slot:'external',ok:true}; break;
			case 'redialStatus': value = state.redial; break;
				case 'extrasStatus': value = {...extras,sms_job:state.job}; break;
				case 'nat6Status': value = state.nat6; break;
				case 'setNat6':
					value = state.nat6 = {enabled:args.enabled,active:false,device:'',reason:args.enabled ? '等待蜂窝 IPv6 地址' : ''};
					break;
				case 'save': case 'saveProfile': value = {pending:args.slot}; break;
				case 'radio': value = {applied:1}; break;
				case 'radioReadback': value = {mode_pref:'AUTO',lte_band:'3',band_options:{lte_band:'1:3'},locks:{lte:[],nr:[]},persistence:[false,false]}; break;
				case 'setCellPersistence': value = {verified:true}; break;
				case 'resetRadio': value = {radio:{mode_pref:'AUTO',locks:{lte:[],nr:[]}},unverified:[],skipped_bands:['nr5g_band']}; break;
				case 'cellLock': value = {verified:true,locks:{lte:[{pci:args.pci,channel:args.channel}]}}; break;
				case 'cells': value = args.scan ? (state.scan = {state:'running'}) :
					{cells:['邻区测试'],rows:[{technology:'NR5G',pci:529,channel:625000,rsrp:-89,rsrq:-11}]}; break;
				case 'scanStatus': value = state.scan; break;
				case 'smsArchives': value = args.mailbox ? {messages:[{token:'archive',number:'10000',message:'历史归档',local_only:true}]} : {archives:[{slot:'internal1',mailbox:'archive-id',latest:'2026-11-28',count:1}]}; break;
				case 'smsList': value = {slot:'external',mailbox:'fixture-mailbox',messages:state.messages}; break;
				case 'smsClearLocal': value = {ok:args.mailbox === 'fixture-mailbox'}; break;
				case 'smsDelete': state.messages=state.messages.filter(m=>m.token !== args.token); break;
				case 'smsDeleteBatch': {
					const tokens=args.items.map(item => item.token);
					state.messages=state.messages.filter(m=>!tokens.includes(m.token));
					value={deleted:tokens};
					break;
				}
				case 'smsSend': value={job:state.job={state:'queued',id:args.request_id}}; break;
				case 'diagnostics': value = {report}; break;
				case 'optStatus': value = opt; break;
				case 'optInsights': value = insights; break;
				case 'saveWifi': value = {settings:{...opt.settings,wifi_enabled:args.enabled,wifi_allow_dfs:args.allow_dfs}}; break;
				case 'saveOptimizer': {
					const {cloud_token, clear_cloud_token, provider_api_key, clear_provider_api_key, ...saved} = args;
					value = {settings:{...saved,cloud_token_configured:!!cloud_token && !clear_cloud_token,
						provider_api_key_configured:!!provider_api_key && !clear_provider_api_key}};
					break;
				}
				case 'optModels': value = {models:[{id:'deepseek-chat',name:'deepseek-chat'},{id:'deepseek-reasoner',name:'deepseek-reasoner'}],truncated:false}; break;
				case 'optTestModel': value = {ok:true,latency_ms:820,policy:{ttl_min:360,slots:[{hours:'00-24',prefer:['unlock']}],
					explain:'信息不足，保持自动选网'},usage:{input:900,output:120,cache_read:0}}; break;
				case 'optCommand': value = args.command === 'speedtest' ? {error:'未配置测速地址'} : args.command === 'diagnose' ? {text:'## iw reg get\ncountry 00: DFS-UNSET'} : {queued:args.command}; break;
				case 'placementStatus': value = wizard; break;
				case 'placement': value = placement(args); break;
				}
			}
			else if (object === 'file' && method === 'list') value = {entries:[]};
			else if (object === 'file' && method === 'read' && msg.params[3].path === '/var/run/c8-cellular/opt-live')
				value = {data:JSON.stringify({score:66.5,rsrp:-92,sinr:12,tech:'NR5G',ant:{NR5G:[-86,-94,-103,-112]}})};
		}
		return {jsonrpc:'2.0',id:msg.id,result:code ? [code] : [0,value]};
	}
	async function route(req) {
		const url = new URL(req.request().url());
		assert.equal(url.hostname,'c8.test');
		const p = url.pathname;
		if (p === '/ubus/' || p.startsWith('/ubus/')) {
			const msgs = req.request().postDataJSON();
			const json = Array.isArray(msgs) ? msgs.map(dispatch) : dispatch(msgs);
			if (msgs.params?.[2] === 'liveSignal' && state.delaySignal) {
				const delay = state.delaySignal;
				state.delaySignal = 0;
				await new Promise(resolve => setTimeout(resolve,delay));
			}
			return req.fulfill({json});
		}
		if (p === '/') return req.fulfill({status:302,headers:{location:'/admin/home'}});
		if (p === '/at') return req.fulfill({contentType:'text/html; charset=utf-8',body:documentHTML(readonly,'c8cell_at')});
		const entry = menu[p.slice(1)];
		if (entry?.action.type === 'alias') {
			const target = menu[entry.action.path];
			return req.fulfill({contentType:'text/html; charset=utf-8',body:documentHTML(readonly,target.action.path,entry.action.path)});
		}
		if (entry?.action.type === 'view')
			return req.fulfill({contentType:'text/html; charset=utf-8',body:documentHTML(readonly, entry.action.path, p.slice(1))});
		let file;
		if (p.startsWith('/assets/')) {
			const name=p.slice(8);
			const wrapper = Object.entries(menu).find(([key,entry]) => key.startsWith('admin/cellular/') && entry.action.type === 'view' && 'view/'+entry.action.path+'.js' === name);
			if (wrapper && !installed[name]) return req.fulfill({contentType:'application/javascript; charset=utf-8',body:
				fs.readFileSync(path.join(pkg,'page.js.in'),'utf8').replaceAll('@route@',wrapper[0].split('/').at(-1))});
			file=installed[name] ? path.join(pkg,installed[name]) : path.join(resources,name);
		}
		if (p.startsWith('/theme/')) file=path.join(aurora || theme,p.slice(7));
		if (!file || !fs.existsSync(file)) return req.fulfill({status:404,body:'missing '+p});
		return req.fulfill({path:file,contentType:file.endsWith('.js')?'application/javascript; charset=utf-8':
			file.endsWith('.css')?'text/css; charset=utf-8':'application/octet-stream'});
	}
	return {state,route};
}
async function scenario(browser, readonly) {
	const context = await browser.newContext({viewport:{width:Number(process.env.C8_WIDTH) || 390,height:844},acceptDownloads:true});
	const page = await context.newPage(), {state,route} = fixture(readonly), errors=[];
	page.on('pageerror',e=>errors.push(e.message));
	page.on('dialog', d=>d.accept());
	await context.route('**/*',route);
	const go = name => page.goto('http://c8.test/admin/cellular/'+name);
	const button = name => page.getByRole('button',{name,exact:true});
	const click = name => button(name).click();
	async function confirmed(name) {
		await click(name);
		await click('继续操作');
	}
	const called = method => state.called.filter(([m])=>m===method);
	async function latest(method, count=1) {
		for (let i=0;i<100 && called(method).length<count;i++) await new Promise(r=>setTimeout(r,30));
		assert.ok(called(method).length >= count,method+' did not run');
		return called(method).at(-1)[1];
	}
	try {
		await page.goto('http://c8.test/admin/home');
		await page.getByText('中国联通', {exact:false}).first().waitFor();
		await page.getByText('1 KiB/s',{exact:true}).waitFor();
		const hero = page.locator('.c8-home-hero');
		await hero.getByText('强度优秀').waitFor();
		await hero.getByText('SINR 0 dB').waitFor();
		if (!readonly) {
			state.radioState = 'busy';
			await hero.getByText(/上次采样.*更新中/).waitFor({timeout:9000});
			assert.match(await hero.innerText(), /-88/);
			state.faults.liveSignal = 'temporary';
			await page.waitForTimeout(1800);
			assert.match(await hero.innerText(), /-88/);
			delete state.faults.liveSignal;
			state.radioState = 'registered';
			state.fixedStamp = Math.floor(Date.now()/1000);
			await hero.getByText(/上次采样/).waitFor({state:'hidden'});
			await hero.getByText('等待信号更新').waitFor({timeout:18000});
			assert.doesNotMatch(await hero.innerText(), /5G SA|-88|PCI|SINR/);
			delete state.fixedStamp;
			await hero.getByText('-88',{exact:true}).waitFor();
			state.delaySignal = 8500;
			await hero.getByText(/上次采样.*更新中/).waitFor({timeout:9000});
		}
		state.radioState = 'searching';
		await hero.getByText('正在搜网').waitFor();
		if (!readonly) await page.waitForTimeout(3100);
		assert.doesNotMatch(await hero.innerText(), /中国联通|5G SA|-88|优秀|PCI|ARFCN|SINR/);
		state.radioState = 'registered';
		await hero.getByText('-88',{exact:true}).waitFor();
		await page.getByText('验收客户端',{exact:true}).waitFor();
		await page.getByText('300 Mbps / 50 Mbps',{exact:true}).waitFor();
		await page.getByText(readonly ? 'QCI' : '5QI（网络下发）',{exact:true}).waitFor();
		await page.getByRole('heading',{name:'邻区',exact:true}).waitFor();
		assert.equal(await page.getByText('123456789012345',{exact:true}).count(),0);
		if (!readonly) {
			await click('卡号信息');
			await page.getByText('123456789012345',{exact:true}).waitFor();
		}
		assert.equal(await page.locator('[data-tab]').count(),0);
		await go('simcard');
		if (readonly) {
			assert.ok(await button('提交一次 PIN').isDisabled());
			await go('device');
			assert.ok(await button('关闭模组').isDisabled());
			await go('sms');
			assert.equal(called('smsList').length,0);
			assert.equal(state.called.some(([name])=>write.includes(name)),false);
		} else {
			const apn = page.getByLabel('本卡 APN').first();
			const saveProfile = button('保存拨号配置').first();
			assert.equal(await apn.inputValue(),'test.example');
			await apn.fill('bad apn');
			await saveProfile.click();
			await page.getByText(/APN 仅可包含/).waitFor();
			assert.equal(called('saveProfile').length,0);
			await apn.fill('new.example');
			await saveProfile.click();
			await click('继续操作');
			assert.deepEqual(await latest('saveProfile'),{slot:'external',apn:'new.example',pdp:'ipv4v6',auth:'inherit',username:'',password:''});
			await page.getByText(/正在验证目标卡拨号/).waitFor();
			state.faults.pin = 'SIM 未请求 PIN';
			await page.getByLabel('当前 SIM 的 PIN').fill('1234');
			await confirmed('提交一次 PIN');
			await page.getByText('SIM 未请求 PIN',{exact:true}).waitFor();
			assert.equal(await page.getByLabel('当前 SIM 的 PIN').inputValue(),'');
			await go('device');
			await confirmed('立即重拨'); await latest('redial');
			await page.getByText(/重拨已排队/).waitFor();
			assert.ok(await button('立即重拨').isDisabled());
			state.redial = {state:'done',slot:'external',ipv4:true,ipv6:true};
			await page.getByText('重拨成功 · 外置 SIM · IPv4 / IPv6',{exact:true}).waitFor();
			await confirmed('关闭模组'); assert.equal((await latest('power')).enabled,false);
			await go('locks');
			await page.getByLabel('NR NSA 频段').fill('restore');
			await confirmed('应用无线设置'); assert.equal((await latest('radio')).nsa,'restore');
			await click('读取邻区'); await page.getByRole('cell',{name:'625000',exact:true}).waitFor();
			await page.getByRole('radio',{name:'选择邻区 NR5G PCI 529 信道 625000'}).check();
			await page.getByLabel('邻区排序').selectOption('pci');
			await click('应用所选邻区');
			assert.equal(await page.getByLabel('信道号（EARFCN / NR-ARFCN）').inputValue(),'625000');
			assert.equal(called('cellLock').length,0);
			await confirmed('扫描可用小区'); await page.getByText('扫描中，请稍候…',{exact:true}).waitFor();
			state.scan = {state:'done',cells:['+QSCAN: "NR5G",460,01,627264,529,-46,-11,71,1'],
				rows:[{technology:'NR5G',channel:627264,pci:529,operators:['46001'],rsrp:-46,rsrq:-11},
					{technology:'LTE',channel:1850,pci:35,operators:['46001'],rsrp:-97,rsrq:-11}]};
			const exporting = page.waitForEvent('download');
			await click('导出基站 JSON');
			const cells = JSON.parse(fs.readFileSync(await (await exporting).path(),'utf8'));
			assert.deepEqual(cells.scan.cells,state.scan.cells);
			await page.getByRole('radio',{name:'选择 NR5G PCI 529 信道 627264'}).check();
			await page.getByLabel('扫描结果排序').selectOption('channel');
			assert.ok(await page.getByRole('radio',{name:'选择 NR5G PCI 529 信道 627264'}).isChecked());
			await click('应用所选小区');
			assert.equal(await page.getByLabel('PCI',{exact:true}).inputValue(),'529');
			assert.equal(called('cellLock').length,0);
			await page.getByRole('radio',{name:'选择 LTE PCI 35 信道 1850'}).check();
			await confirmed('应用所选小区');
			assert.deepEqual(await latest('cellLock'),{technology:'lte',pci:35,channel:1850,scs:0,band:0});
			await page.getByText('小区锁定',{exact:true}).click();
			await page.getByText('小区锁定',{exact:true}).click();
			await page.getByLabel('PCI',{exact:true}).fill('0');
			await page.getByLabel('信道号（EARFCN / NR-ARFCN）').fill('1200');
			await confirmed('锁定小区'); assert.equal((await latest('cellLock',2)).pci,0);
			await page.getByText('LTE 小区锁定：PCI 0 · 信道 1200',{exact:true}).waitFor();
			await confirmed('恢复自动选网'); await latest('resetRadio');
			await page.getByText('缺少原始列表，保留 NR SA 频段',{exact:true}).waitFor();
			await go('optimizer');
			await page.getByText('学习中（只建议，不改设置）',{exact:true}).waitFor();
			await page.getByText('近 15 分钟 Ping 原始丢包率 33.3%',{exact:true}).waitFor();
			await page.getByText(/120\.80\.80\.80\s+收到 0 \/ 3 包/).waitFor();
			await page.getByRole('cell',{name:'LTE 1850/36',exact:true}).first().waitFor();
			await page.getByText('设置与路由器一致',{exact:true}).waitFor();

			await page.getByText('判断模型：LTE 1850/36 更好的概率 82%',{exact:true}).waitFor();
			await page.getByRole('tab',{name:'判断模型'}).click();
			await page.getByText('晚高峰时段',{exact:true}).waitFor();
			await page.getByRole('tab',{name:/云端交互/}).click();
			await page.locator('.c8o-exchange summary').first().click();
			await page.getByText(/"kpi_15m"/).first().waitFor();
			assert.ok(await page.getByText(/没有卡号、IMSI 或 IMEI/).first().isVisible());
			await page.getByRole('tab',{name:'本地分析'}).click();
			await page.getByText('无线信道优化未启用',{exact:true}).waitFor();
			await page.getByLabel('启用无线信道优化',{exact:true}).check();
			await click('保存无线设置');
			assert.deepEqual(await latest('saveWifi'),{enabled:true,allow_dfs:false});
			await page.getByText('无线设置已保存。',{exact:true}).waitFor();
			await page.getByText('149',{exact:true}).waitFor();
			await click('立即扫描');
			assert.equal((await latest('optCommand')).command,'wifi_scan');
			await page.getByLabel('国家或地区',{exact:true}).selectOption('JP');
			await page.getByText(/2.4 GHz：1–13 · 5 GHz：36–64、100–144/).waitFor();
			await click('应用地区并重启无线');
			await page.getByRole('button',{name:'继续',exact:true}).click();
			await page.getByText('已设为 JP，无线恢复后将重新扫描。',{exact:true}).waitFor();
			assert.deepEqual(await latest('optCommand'),{command:'wifi_country',country:'JP'});
			await click('诊断信息');
			assert.match(await page.locator('.c8o-diag textarea').inputValue(), /DFS-UNSET/);
			await page.getByRole('radio',{name:'自动',exact:true}).check();
			await page.getByLabel('切换所需收益（%）').fill('20');
			await page.getByText('有未保存的修改',{exact:true}).waitFor();
			assert.ok(await page.getByLabel('提供商').isHidden());
			await page.getByLabel('启用云端决策',{exact:true}).check();
			await page.getByLabel('提供商').selectOption('deepseek');
			assert.equal(await page.getByLabel('接口协议').inputValue(),'openai_chat_completions');
			assert.equal(await page.getByLabel('接口地址',{exact:true}).inputValue(),'https://api.deepseek.com/v1');
			const providerKey = page.getByLabel('API 密钥',{exact:true});
			assert.equal(await providerKey.getAttribute('placeholder'),'粘贴 API Key');
			await providerKey.fill('sk-test');
			await click('获取模型列表');
			assert.deepEqual(await latest('optModels'),{protocol:'openai_chat_completions',base_url:'https://api.deepseek.com/v1',api_key:'sk-test'});
			await page.getByLabel('可用模型').selectOption('deepseek-reasoner');
			assert.equal(await page.getByLabel('模型',{exact:true}).inputValue(),'deepseek-reasoner');
			await click('测试连接');
			await page.getByText(/信息不足，保持自动选网/).waitFor();
			await page.getByText('820 ms',{exact:true}).waitFor();
			assert.deepEqual(await latest('optTestModel'),{protocol:'openai_chat_completions',base_url:'https://api.deepseek.com/v1',
				model:'deepseek-reasoner',api_key:'sk-test',json_mode:'prompt',effort:''});
			await click('保存优化设置');
			assert.deepEqual(await latest('saveOptimizer'),{mode:'auto',decision_minutes:5,min_dwell_minutes:45,gain_percent:20,
				quiet_hours:'',speedtest_url:'',speedtest_daily_mb:300,cloud_enabled:true,cloud_mode:'direct',cloud_url:'',cloud_token:'',
				clear_cloud_token:false,provider_protocol:'openai_chat_completions',provider_base_url:'https://api.deepseek.com/v1',
				provider_model:'deepseek-reasoner',provider_api_key:'sk-test',clear_provider_api_key:false,provider_json_mode:'prompt',provider_effort:''});
			await page.getByText('优化设置已保存。',{exact:true}).waitFor();
			await page.getByText('设置与路由器一致',{exact:true}).waitFor();
			assert.equal(await providerKey.inputValue(),'');
			assert.equal(await providerKey.getAttribute('placeholder'),'已保存；留空保留');
			await confirmed('恢复自动选网并暂停 24 小时');
			assert.equal((await latest('optCommand')).command,'release');
			await go('placement');
			await page.getByText('第 1 步：开始向导',{exact:true}).waitFor();
			assert.ok(await page.locator('button',{hasText:'记录当前位置'}).evaluate(b => b.disabled && !!b.closest('[inert]')));
			await click('开始向导');
			assert.equal((await latest('placement')).action,'start');
			await page.getByText('66.5',{exact:true}).waitFor();
			assert.ok(await button('用手机校准方向').isDisabled());
			await page.getByText('需 HTTPS 才能读取指南针',{exact:true}).waitFor();
			await page.getByText('已朝向最强方向',{exact:true}).waitFor();
			await page.getByText('扁平盒式',{exact:true}).click();
			await click('清空');
			await page.getByText('向左转约 40°',{exact:true}).waitFor();
			await click('开始旋转');
			await click('结束旋转');
			assert.equal((await latest('placement',3)).action,'rotate_stop');
			await page.getByText(/最佳朝向：/).waitFor();
			await page.getByText('建议朝向：约 120°',{exact:true}).waitFor();
			await page.getByLabel('位置名称').fill('窗边');
			await click('记录当前位置');
			assert.deepEqual(await latest('placement',4),{action:'spot',label:'窗边',turns:1,headings:[]});
			await page.getByText('已记录「窗边」作为起点：66.5 分',{exact:true}).waitFor();
			const sheet = page.getByRole('button',{name:/^位置记录/});
			if (await sheet.isVisible()) await sheet.click();
			await page.getByRole('cell',{name:'窗边',exact:true}).waitFor();
			if (await sheet.isVisible()) await click('收起');
			await click('结束向导');
			assert.equal((await latest('placement',5)).action,'stop');
			await go('sms');
			await page.getByRole('button',{name:/10010/}).click();
			await page.locator('.c8-message').getByText(/<img src=x onerror=/).waitFor();
			assert.equal(await page.locator('.c8-message img').count(),0);
			await click('回复');
			assert.equal(await page.getByLabel('收件号码').inputValue(),'10010');
			const draft = page.getByLabel('短信内容',{exact:true});
			await draft.fill('test message');
			state.faults.smsSend = '提交结果尚未确认';
			await draft.press('Enter');
			await click('继续操作');
			const firstId = (await latest('smsSend')).request_id;
			assert.match(firstId,/^[0-9a-f]{32}$/);
			await page.getByText('提交结果尚未确认',{exact:true}).waitFor();
			assert.equal(await page.getByLabel('短信内容',{exact:true}).inputValue(),'test message');
			delete state.faults.smsSend;
			await confirmed('发送短信');
			assert.equal((await latest('smsSend',2)).request_id,firstId);
			await page.getByText('最近发送：排队中',{exact:true}).waitFor();
			state.faults.smsDelete = 'SIM 或短信内容已变化';
			await confirmed('删除');
			await page.getByText(/SIM 或短信内容已变化/).waitFor();
			assert.equal(await page.locator('.c8-message').count(),1);
			delete state.faults.smsDelete;
			await confirmed('删除'); assert.equal((await latest('smsDelete',2)).token,'test-token');
			await page.getByText('收件箱为空',{exact:true}).waitFor();
			state.messages = [2,3,4].map(i=>({index:i,token:'token-'+i,number:'10010',message:'短信 '+i}));
			await click('刷新收件箱');
			await click('批量管理');
			await page.getByLabel('选择短信 2',{exact:true}).check();
			await page.getByLabel('选择短信 4',{exact:true}).check();
			await confirmed('删除所选');
			assert.deepEqual((await latest('smsDeleteBatch')).items.map(m=>m.index).sort(),[2,4]);
			assert.deepEqual(state.messages.map(m=>m.index),[3]);
			await page.getByLabel('短信来源').selectOption('archive-id');
			await page.getByRole('button',{name:/10000/}).click();
			await page.locator('.c8-message').getByText('历史归档').waitFor();
			assert.equal(await button('删除').count(),0);
			assert.ok(await draft.isHidden());
			await page.getByLabel('短信来源').selectOption('');
			await page.getByRole('button',{name:/10010/}).waitFor();
			await go('traffic'); await page.getByRole('rowheader',{name:'2026-11-29',exact:true}).waitFor();
		}
		await go('settings');
		const nat = page.getByLabel('蜂窝 IPv6 出站兼容（NAT66）',{exact:true});
		await page.getByText(/保留原生 IPv6 地址.*历史前缀或本地唯一地址（ULA）.*经蜂窝出站时会转换.*取决于运营商路由和入站防火墙规则/).waitFor();
		if (!readonly) {
			assert.equal(await nat.isChecked(),false);
			await nat.check();
			state.faults.setNat6 = '规则验证失败';
			await click('应用 IPv6 兼容设置');
			await page.getByText('规则验证失败',{exact:true}).waitFor();
			assert.equal(state.nat6.enabled,false);
			delete state.faults.setNat6;
			await click('应用 IPv6 兼容设置');
			assert.equal((await latest('setNat6',2)).enabled,true);
			await page.getByText('已启用，等待生效 · 等待蜂窝 IPv6 地址',{exact:true}).waitFor();
			await nat.uncheck();
			await click('应用 IPv6 兼容设置');
			assert.equal((await latest('setNat6',3)).enabled,false);
			await page.getByText('已关闭',{exact:true}).waitFor();
			assert.equal(called('saveExtras').length,0);
			await page.getByLabel('有线 WAN / 蜂窝 IPv4 故障转移').check();
			await click('应用接入监测设置');
			assert.equal((await latest('saveFailover')).failover,true);
		} else {
			assert.ok(await nat.isChecked());
			assert.ok(await nat.isDisabled());
			assert.ok(await button('应用 IPv6 兼容设置').isDisabled());
			await page.getByText('规则已生效 · wwan0',{exact:true}).waitFor();
			assert.equal(called('setNat6').length,0);
		}
		await go('device');
		await button('下载脱敏诊断 JSON').waitFor();
		const [diagnostic] = await Promise.all([page.waitForEvent('download'),click('下载脱敏诊断 JSON')]);
		const report = JSON.parse(fs.readFileSync(await diagnostic.path(),'utf8'));
		assert.equal(report.board,'nradio,c8-660');
		await page.goto('http://c8.test/at');
		const command = page.getByLabel('AT 命令');
		await command.waitFor();
		if (readonly) {
			assert.ok(await command.isDisabled());
			assert.ok(await button('发送').isDisabled());
			assert.equal(called('atQuery').length,0);
		} else {
			await click('AT+CSQ');
			await command.press('Enter');
			await page.getByRole('log').getByText(/CSQ: 31,99/).waitFor();
			assert.equal((await latest('atQuery')).command,'AT+CSQ');
			await command.fill('AT+CFUN=0');
			await click('发送');
			await page.getByRole('log').getByText(/仅支持页面列出/).waitFor();
			await click('清屏');
			await page.getByRole('log').getByText('就绪。').waitFor();
		}
		const routes = {
			sim:['双 SIM 卡','应用卡槽与拨号设置'],
			locks:['网络锁定','应用无线设置'],
			optimizer:['智能优化','保存优化设置'],
			placement:['摆放向导','开始向导'],
			sms:['短信','刷新收件箱'],
			'sms-forward':['短信转发','应用通知设置'],
			at:['AT 终端','发送'],
			ttl:['蜂窝 TTL 与跳数限制','应用设置'],
			device:['设备管理','立即重拨'],
			settings:['适配设置','保存适配设置'],
			traffic:['流量统计','保存流量套餐'],
			simcard:['SIM 卡设置','提交一次 PIN']
		};
		assert.deepEqual(Object.keys(menu).filter(key => key.startsWith('admin/cellular/') && menu[key].title)
			.map(key => key.split('/').at(-1)),Object.keys(routes));
		for (const [entry,[heading,action]] of Object.entries(routes)) {
			await page.goto('http://c8.test/admin/cellular/'+entry);
			await page.getByRole('heading',{name:heading,exact:true}).first().waitFor();
			await button(action).waitFor();
			assert.equal(await button(action).isDisabled(),readonly,entry+' permission');
			assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),entry+' mobile overflow');
			if (entry === 'sms-forward' || entry === 'settings') {
				const check = page.getByRole('checkbox').first();
				const rect = await check.boundingBox();
				assert.ok(rect.width <= 48 && rect.height >= 12 && rect.width <= 2.5 * rect.height,entry+' checkbox sizing '+JSON.stringify(rect));
				assert.ok(await button(action).evaluate(el => el.offsetHeight >= 35));
			}
			assert.equal(await page.locator('[data-tab]').count(),0,entry+' duplicate navigation');
			if (entry === 'sim') assert.equal(await page.getByLabel('本卡 APN').count(),0);
			if (entry === 'simcard') assert.equal(await page.getByLabel('首选卡槽',{exact:true}).count(),0);
			if (entry === 'device') await page.getByRole('cell',{name:'qmi_wwan',exact:true}).waitFor();
			if (entry === 'sms-forward') {
				for (const title of ['Telegram','邮箱','转发到手机','投递日志'])
					await page.getByRole('heading',{name:title,exact:true}).waitFor();
				const preset = page.getByLabel('填入正文预设',{exact:true});
				if (readonly) assert.ok(await preset.isDisabled());
				else {
					const bot = page.getByLabel('Bot token',{exact:true});
					assert.equal(await bot.getAttribute('placeholder'),'已保存，留空保留');
					await page.getByLabel('只转发这些发件人',{exact:true}).fill('106*');
					await page.getByLabel('忽略这些发件人',{exact:true}).fill('10699');
					await page.getByLabel('正文含任一关键词',{exact:true}).fill('验证码');
					await preset.selectOption('feishu');
					assert.equal(await page.getByLabel('成功回执（字段=值）',{exact:true}).inputValue(),'code=0');
					await page.getByLabel('向 Telegram 转发',{exact:true}).check();
					await page.getByLabel('Chat ID 或 @频道',{exact:true}).fill('@example');
					await click(action);
					await page.getByText('转发设置已保存。',{exact:true}).waitFor();
					const saved = state.called.filter(([name]) => name === 'saveNotifications').at(-1)[1].forward;
					assert.equal(saved.telegram,true);
					assert.equal(saved.chat,'@example');
					assert.equal(saved.fmt,'json');
					assert.deepEqual([saved.allow,saved.deny,saved.keywords],['106*','10699','验证码']);
					assert.equal(saved.bot,'');
					assert.ok(!saved.clear.includes('bot'));
					assert.equal(await bot.getAttribute('placeholder'),'已保存，留空保留');
				}
			}
			if (entry === 'traffic') {
				await page.getByRole('heading',{name:'现场测试套餐',exact:true}).waitFor();
				await page.getByRole('progressbar',{name:'今日用量 · 2026-11-29已用比例',exact:true}).waitFor();
				const daily = page.getByLabel('每日提醒额度（MiB）',{exact:true});
				assert.equal(await daily.inputValue(),'64');
				if (readonly) assert.ok(await daily.isDisabled());
				else {
					await daily.fill('80');
					await click(action);
					assert.deepEqual(await latest('saveTrafficPlan'),{name:'现场测试套餐',daily_quota_mib:80,quota_mib:512,cycle_day:1});
					await page.getByText('流量套餐已保存。',{exact:true}).waitFor();
					await page.getByLabel('计量方向',{exact:true}).selectOption('rx');
					await page.getByLabel('用量预警（%）').fill('80');
					await page.getByRole('button',{name:'保存计量规则'}).click();
					assert.deepEqual(await latest('saveTrafficPolicy'),{mode:'rx',warn:80,daily_cut:false,cycle_cut:false});
					await page.getByLabel('本期已计费用量（GiB）').fill('0.5');
					await page.getByRole('button',{name:'校准本期用量'}).click();
					assert.equal((await latest('editTrafficUsage')).bytes,'536870912');
				}
			}
			if (entry === 'ttl' && !readonly) {
				await page.getByLabel('启用蜂窝出站设置').check();
				await page.getByLabel('IPv4 TTL',{exact:true}).fill('65');
				await click(action);
				assert.deepEqual(await latest('setTtl'),{enabled:true,ttl:65,hop_limit:0});
				await page.getByText('规则已生效',{exact:true}).waitFor();
			}
			if (entry === 'settings' && !readonly) {
				await page.getByLabel('页面刷新间隔（秒）').fill('15');
				await click(action);
				assert.deepEqual(await latest('saveAdapter'),{at_port:'',refresh_seconds:15});
				await page.getByText('已保存。重新打开蜂窝页面后使用新的刷新间隔。',{exact:true}).waitFor();
			}
		}
		await page.goto('http://c8.test/admin/cellular/overview');
		await page.getByText('中国联通',{exact:false}).first().waitFor();
		assert.equal(await page.locator('[data-tab]').count(),0);
		if (readonly) assert.equal(state.called.some(([name]) => write.includes(name)),false);
		assert.deepEqual(errors,[]);
		assert.deepEqual(state.invalid,[]);
	} catch(e) {
		console.error('Browser errors:',errors,'Page text:',(await page.locator('body').innerText()).slice(-2000));
		throw e;
	} finally { await context.close(); }
}
(async()=>{
	const browser=await chromium.launch({headless:true,...(process.env.C8_CHROME ? {executablePath:process.env.C8_CHROME} : {})});
	try { await scenario(browser,false); await scenario(browser,true); console.log('PASS: mobile LuCI admin and read-only sessions'); }
	finally { await browser.close(); }
})().catch(e=>{console.error(e);process.exitCode=1;});
