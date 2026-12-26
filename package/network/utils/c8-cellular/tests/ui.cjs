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
const installed = {'view/c8cell_home.js':'overview.js','c8cell/dashboard.js':'common.js','cellular/ui-kit.js':'ui-kit.js','cellular/ui-kit.css':'ui-kit.css'};
for (const name of ['sim','sms','forward','locks','traffic','plan','modem','exit','at','optimizer','placement']) installed['view/c8cell_'+name+'.js'] = name+'.js';
const schema = JSON.parse(fs.readFileSync(path.join(pkg,'rpc'),'utf8').match(/<<'JSON'\r?\n([\s\S]+?)\r?\nJSON\b/)[1]);
const access = JSON.parse(fs.readFileSync(path.join(pkg,'acl.json'),'utf8'))['c8-cellular'];
const read = access.read.ubus['c8.cellular'], write = access.write.ubus['c8.cellular'];
assert.deepEqual([...read,...write].sort(),Object.keys(schema).sort());
// Follows aliases and "firstchild" groups the way LuCI's dispatcher does.
function resolve(key) {
	for (let i = 0; i < 9 && menu[key]; i++) {
		const {type, path:target} = menu[key].action;
		if (type === 'view') return [key,target];
		key = type === 'alias' ? target : Object.keys(menu).filter(k => k.startsWith(key+'/') && k.split('/').length === key.split('/').length+1 && menu[k].title)
			.sort((a,b) => menu[a].order-menu[b].order)[0];
	}
	return null;
}

function documentHTML(readonly, viewName, route) {
	const env = { media:'/theme',resource:'/assets',scriptname:'/cgi-bin/luci',documentroot:'/www',
		dispatchpath:[],requestpath:route.split('/'),ubuspath:'/ubus/',
		sessionid:'fixture',nodespec:{satisfied:true,readonly},pollinterval:60,token:'fixture' };
	return '<!doctype html><html lang="zh-Hans" data-darkmode="'+(process.env.C8_DARK === '1')+'"><head><meta name="viewport" content="width=device-width,initial-scale=1">'+
		(aurora ? '<link rel="stylesheet" href="/theme/main.css">' : '<link rel="stylesheet" href="/theme/cascade.css"><link rel="stylesheet" href="/theme/mobile.css">')+
		'<script src="/assets/cbi.js"></script><script src="/assets/luci.js"></script>'+
		'<script>window.L=new LuCI('+JSON.stringify(env)+');</script></head>'+
		'<body data-page="'+route.replaceAll('/','-')+'"><div id="maincontent" class="container"><div id="tabmenu"><ul class="tabs"><li>主题页签</li></ul></div><div id="view"></div></div><script>L.require("view.'+viewName+'");</script></body></html>';
}
function fixture(readonly, scene = () => {}) {
	const now = Math.floor(Date.now()/1000), MIB = 1048576, GIB = 1073741824;
	const day = offset => { const d = new Date(); d.setDate(d.getDate()+offset); return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0'); };
	const recent = Object.fromEntries(Array.from({length:30},(_,i) => [day(i-29),{rx:(1.4+1.1*Math.sin(i*1.3)+(i%7 > 4 ? 1.6 : 0))*GIB,tx:(.25+.12*Math.sin(i))*GIB}]));
	const fx = {};
	const state = fx.state = {called:[], faults:{}, invalid:[], redial:{state:'idle'}, job:null, scan:{state:'idle'},
		nat6:{enabled:readonly,active:readonly,device:readonly ? 'wwan0' : '',reason:''},
		messages:[{index:0,token:'test-token',number:'10010',date:new Date(Date.now()-3600e3).toISOString(),message:'<img src=x onerror="window.injected=true">'},
			{index:3,token:'code-token',number:'106980095188',date:new Date(Date.now()-60e3).toISOString(),message:'【云盘】验证码 482913，5 分钟内有效，请勿告诉他人。'}]};
	const sim = fx.sim = {slot:'external',internal_count:1,auto_switch:false,quota_mib:512,cycle_day:1,
		profiles:{external:{apn:'test.example',pdp:'ipv4v6'},internal1:{apn:'card1.example',pdp:'ip'},internal2:{apn:'',pdp:'ipv6'}}};
	const status = fx.status = {observed:now,active:'external',sim:'READY',configured_slots:['external','internal1'],slot_states:{external:{sim:'READY',observed:now},internal1:{sim:'READY',observed:now-90000}},
		selector_available:true,up:true,pending:false,uptime:14430,enabled:true,technology:'NR5G-SA',vendor:'Quectel',model:'RM520N-CN',revision:'RM520NCNAAR03A04M4G',temperature_c:47,l3_device:'wwan0',dns:['119.29.29.29'],
		ipv4:['192.0.2.1'],ipv6:['2001:db8::1'],registration:['NR 0,1'],link_action:'已连接',traffic:{rx:7e9,tx:4e8},
		qos:{kind:readonly ? 'QCI' : '5QI',source:readonly ? 'at' : 'nas',cid:1,value:9,dl_ambr_kbps:300000,ul_ambr_kbps:50000},
		signals:[{technology:'NR5G-SA',pci:529,channel:627264,band:78,rsrp:-92,rsrq:-11,sinr:10,scs:30}],
		neighbours:[{technology:'NR5G',pci:660,channel:428910,rsrp:-88,rsrq:-11},{technology:'NR5G',pci:531,channel:627264,rsrp:-99,rsrq:-13},{technology:'LTE',pci:36,channel:1850,rsrp:-95,rsrq:-12}],operator:'46001'};
	const radio = fx.radio = {mode_pref:'AUTO',nr5g_disable_mode:'0',data_roaming:'1',lte_band:'1:3:8',nr5g_band:'1:28:78',nsa_nr5g_band:'41:78',
		band_options:{lte_band:'1:3:5:8:34:38:39:40:41',nr5g_band:'1:28:41:78:79',nsa_nr5g_band:'41:78:79'},locks:{lte:[],nr:[{pci:529,channel:627264,scs:30,band:78}]},persistence:[false,false]};
	const report = {board:'nradio,c8-660'};
	const hours = (shift, weight) => Array.from({length:24},(_,h) => (h*7+shift)%5 === 0 && weight < 3 ? null : [Math.round(62+18*Math.sin((h+shift)/3.2)),+(weight*(.6+((h*3+shift)%5)/5)).toFixed(1)]);
	const clock = new Date(), h = clock.getHours()+clock.getMinutes()/60, weekday = [0,6].includes(clock.getDay()) ? 'we' : 'wd';
	const opt = fx.opt = {settings:{mode:'suggest',decision_minutes:5,min_dwell_minutes:45,gain_percent:15,quiet_hours:'',speedtest_url:'',
		speedtest_daily_mb:300,cloud_enabled:false,cloud_mode:'direct',cloud_url:'',cloud_token_configured:false,
		provider_protocol:'openai_chat_completions',provider_base_url:'',provider_model:'',provider_api_key_configured:false,
		provider_json_mode:'prompt',provider_effort:'',wifi_enabled:false,wifi_allow_dfs:false},
		status:{observed:now,mode:'suggest',state:'学习中（只建议，不改设置）',config:{label:'NR 627264/529',owner:'optimizer'},trial:null,
			serving:{label:'NR 627264/529',tech:'NR5G-SA',band:78,rsrp:-92,rsrq:-11,sinr:10,ca:'n78'},kpi:{q:62.5,rtt50:31,rtt95:48,loss:0,raw_loss:33.3,targets:{'120.80.80.80':[3,0],'223.5.5.5':[3,3],'119.29.29.29':[3,3]},drops:0,n:96},
			policy:{source:'local'},cloud:{enabled:false,note:''},switches_today:2,pause_until:0,
			decision:{text:'倾向切换到 NR 428910/660（2/3 次确认）：判断模型',t:now-120},candidates:[]},
		log:[{t:now-120,kind:'suggest',msg:'建议切换到 NR 428910/660：判断模型：NR 428910/660 比当前更好的概率 82%（预计 78 分，当前 62 分）'},{t:now-3600,kind:'action',msg:'已确认 NR 627264/529：质量 70→80 分'},
			{t:now-7200,kind:'rollback',msg:'已回退到 NR 627264/529：评估未达标：质量 70→52 分'},{t:now-90000,kind:'guard',msg:'锁定 LTE 1850/36 时无数据超过 60 秒，已恢复自动选网'}]};
	const insights = fx.insights = {
		lanes:{day:weekday,now:+h.toFixed(3),cells:[{label:'自动选网',current:false,rsrp:null,wd:hours(1,4),we:hours(4,2)},{label:'NR 627264/529',current:true,rsrp:-92,wd:hours(6,6),we:hours(2,5)},{label:'NR 428910/660',current:false,rsrp:-88,wd:hours(11,3),we:hours(9,4)},
			{label:'NR 627264/531',current:false,rsrp:-99,wd:hours(15,1.5),we:hours(17,1.2)},{label:'LTE 1850/36',current:false,rsrp:null,wd:hours(18,2),we:hours(20,2)}],
			route:[[0,'自动选网'],[h*.3,'NR 428910/660'],[h*.55,'NR 627264/529'],[h*.75,'LTE 1850/36'],[h*.75+.25,'NR 627264/529']]},
		analysis:{t:now-60,q_now:62.5,gain_required_pct:15,gate:71.9,
			kpi:{sig:58.2,rtt50:31,rtt95:48,loss:0.2,drops:0,fault:0,dl:86.4,rsrp:-92,sinr:10,n:96},
			current:{label:'NR 627264/529',history_q:61.8,history_hours:9},
			candidates:[{label:'NR 627264/529',current:true,history_q:61.8,history_hours:9,outages:1,predicted_q:62.4,predicted_sd:3.1,expected:62,spread:4,p_better:null,visible_rsrp:-92},
				{label:'NR 428910/660',current:false,history_q:80,history_hours:2,outages:0,predicted_q:76.2,predicted_sd:6.8,expected:78.4,spread:7,p_better:0.82,visible_rsrp:-88},
				{label:'LTE 1850/36',current:false,history_q:null,history_hours:null,outages:0,predicted_q:55,predicted_sd:11.5,expected:55,spread:11.8,p_better:0.08,visible_rsrp:-95}],
			choice:{action:'switch',target_label:'NR 428910/660',reason:'判断模型',source:'model',blocked:null,confirmations:'2/3'},
			policy:{source:'local',version:null,explain:''}},
		model:{name:'判断模型',kind:'在线贝叶斯回归 + Thompson 采样',samples:1284,updated:now-300,residual_sd:4.37,ready:true,
			features:[{name:'偏置',weight:60},{name:'SINR',weight:0.62},{name:'RSRP',weight:0.41},{name:'RSRQ',weight:.24},{name:'时段·正弦',weight:-0.35},{name:'时段·余弦',weight:.2},{name:'周末',weight:-.09},{name:'断网率',weight:-0.58}],
			explore:{today:1,budget:1}},
		exchanges:[{t:now-900,kind:'direct',mode:'direct',trigger:'expired',ok:true,latency_ms:1340,usage:{input:1180,output:164,cache_read:896},
			request:{v:1,hour:21,cells:[{id:'c:3f9a1b',current:true,hist_q:61.8},{id:'c:a07c42',hist_q:80}],kpi_15m:{q:62.5,rtt95:48,loss:0.2,sinr:10}},
			response:{ttl_min:120,slots:[{hours:'21-24',prefer:['c:a07c42']}],explain:'晚间 c:a07c42 历史更稳'},
			raw_text:'{"ttl_min":120,"slots":[{"hours":"21-24","prefer":["c:a07c42"]}],"explain":"晚间 c:a07c42 历史更稳"}',error:null},
			{t:now-4500,kind:'direct',mode:'direct',trigger:'perf_drop',ok:false,latency_ms:20000,usage:null,
				request:{v:1,cells:[{id:'c:3f9a1b'}],kpi_15m:{q:58}},response:null,raw_text:null,error:'请求超时（20 秒）'}],
		wifi:{enabled:false,allow_dfs:false,scanning:null,radios:[
			{radio:'radio0',band:'2g',ifname:'phy0-ap0',configured:'auto',width:20,channel:6,clients:1,neighbors:14,last_scan:now-600,country:'CN',
				current:{channel:6,channels:[6],center:6,score:3.2,aps:7,busy:41,dfs:false,current:true,verified:true},
				candidates:[{channel:1,channels:[1],center:1,score:0.4,aps:2,busy:12,dfs:false,current:false,verified:true},{channel:11,channels:[11],center:11,score:1.1,aps:4,busy:20,dfs:false,current:false,verified:true},
					{channel:6,channels:[6],center:6,score:3.2,aps:7,busy:41,dfs:false,current:true,verified:true}],
				decision:{t:now-600,text:'建议切换：2.4G 信道 6 干扰分 3.2（7 个 AP），信道 1 为 0.4（2 个 AP）'},last_change:null,error:null},
			{radio:'radio1',band:'5g',ifname:'phy1-ap0',configured:'36',width:80,channel:36,clients:2,neighbors:6,last_scan:now-600,country:'CN',
				current:{channel:36,channels:[36,40,44,48],center:42,score:2.4,aps:3,busy:28,dfs:false,current:true,verified:true},
				candidates:[{channel:149,channels:[149,153,157,161],center:155,score:0.8,aps:1,busy:9,dfs:false,current:false,verified:true},
					{channel:52,channels:[52,56,60,64],center:58,score:1.5,aps:1,busy:14,dfs:true,current:false,verified:true},
					{channel:36,channels:[36,40,44,48],center:42,score:2.4,aps:3,busy:28,dfs:false,current:true,verified:true}],
				decision:{t:now-600,text:'5G 倾向信道 149，距上次调整不足 6 小时'},last_change:{t:now-9000,previous:44,channel:36,result:'ok',method:'csa'},error:null}]}};
	const wizard = fx.wizard = {active:false,session:{},live:{},spots:[],score:57,scores:[41.4,64.4,52]};
	function placement(args) {
		if (args.action === 'start') Object.assign(wizard,{active:true,session:{started:Date.now()/1000,until:Date.now()/1000+600},spots:[]});
		if (args.action === 'stop') Object.assign(wizard,{active:false,session:{}});
		if (args.action === 'spot') {
			const score = wizard.scores[wizard.spots.length] ?? 50, spot = {label:args.label,score,rsrp:-92,sinr:12,sigma:1.2,verdict:'first',advice:'已记录起点。换一个位置静置 10 秒后再记录对比',t:Date.now()/1000};
			wizard.spots = [...wizard.spots,spot];
			return {...wizard,comparison:spot};
		}
		if (args.action === 'rotate_stop') return {...wizard,rotation:wizard.rotation || {ok:true,significant:true,best_deg:120,amplitude_db:4.2,advice:'最佳朝向：从起始位置沿你转动的方向转约 120°',samples:96,source:'time'}};
		return {...wizard};
	}
	const extras = fx.extras = {observed:now,
		traffic_plan:{name:'现场测试套餐',daily_quota_mib:10240,quota_mib:204800,cycle_day:1,mode:'total',warn:90,daily_cut:false,cycle_cut:false},
		usage:{date:day(0),cycle_start:day(-20),cycle_end:day(10),cycle_day:1,days_left:10,mode:'total',
			rx:70*GIB,tx:10*GIB,used:80*GIB,today:recent[day(0)],daily_used:recent[day(0)].rx+recent[day(0)].tx,daily_quota_mib:10240,quota_mib:204800,recent_days:recent,
			cycles:{[day(-51)]:{rx:90*GIB,tx:9*GIB},[day(-81)]:{rx:60*GIB,tx:7*GIB},[day(-90)]:{rx:3*GIB,tx:GIB}},by_slot:{external:{rx:66*GIB,tx:9*GIB},internal1:{rx:4*GIB,tx:GIB}}},
		settings:{probe:'1.1.1.1',failover:false,notify_enabled:false,notify_network:false,notify_quota:false,webhook_configured:false},
		wan:{enabled:true,active:'cellular',health:{wan:{up:false,device:'eth1',healthy:false},cellular:{up:true,device:'wwan0',healthy:true}}},notify:{pending_sms:0,pending_events:0},
		delivery_log:[{time:now-7200,event:'sms',target:'webhook',result:'已送达'},{time:now-7198,event:'sms',target:'email',result:'投递失败'},{time:now-600,event:'sms',target:'rules',result:'已过滤'}]};
	fx.forward = {bot_set:true,chat:'@example_old',telegram:false,email:false,sms:false,webhook_on:true,host:'',port:587,tls:'starttls',user:'',sender:'',recipient:'',phone:'',
		template:'{text}\n-- {sender}, {time} ({device})',allow:'',deny:'',keywords:'',fmt:'json',body:'',expect:'',timeout:10,password_set:false,secret_set:false,headers_set:false};
	fx.ttl = {enabled:false,active:false,ttl:0,hop_limit:0,device:'',reason:'已关闭'};
	fx.live = {};
	scene(fx);
	function dispatch(msg) {
		let value = {}, code = 0;
		if (msg.method === 'call') {
			const [,object,method,args] = msg.params;
			if (object === 'c8.cellular') {
				try {
					assert.ok(schema[method],method);
					assert.deepEqual(Object.keys(args).sort(),Object.keys(schema[method]).sort(),method);
					for (const key of Object.keys(args)) assert.equal(typeof args[key],typeof schema[method][key],method+'.'+key);
				} catch(e) { state.invalid.push(e.message); code=2; }
				state.called.push([method,args]);
				if (readonly && !read.includes(method)) code = 6;
				else if (state.faults[method]) value = {error:state.faults[method]};
				else switch (method) {
				case 'status': value = status; break;
				case 'liveSignal':
					value = {state:state.radioState || 'registered', sim:state.radioSim, observed:state.fixedStamp || Math.floor(Date.now()/1000),
						signal:{technology:'NR5G-SA',operator:'46001',band:78,rsrp:-88,rsrq:-11,sinr:0,pci:529,channel:627264}};
					break;
				case 'dashboardSystem': {
					const tick = state.called.filter(([name]) => name === method).length;
					value = {uptime:187200,cpu_total:1000*tick,cpu_idle:820*tick,memory:{MemTotal:256,MemAvailable:128},storage:{total:100,used:20},lan:['192.168.1.1'],sensors:[{name:'cpu-thermal',value:52}],
						access_points:[{ssid:'C8',up:true,hidden:false}],leases:[{host:'验收客户端',address:'192.0.2.30',mac:'02:00:00:00:00:30'},{host:'',address:'192.0.2.31',mac:'02:00:00:00:00:31'}]};
					break;
				}
				case 'modemIdentity': value = {imei:'490154203237518',imsi:'460010000000001',iccid:'89860100000000000001'}; break;
				case 'setModemField': value = {verified:true}; break;
				case 'linkCounters': {
					const tick = state.called.filter(([name]) => name === method).length;
					value = {device:'wwan0',ifindex:2,uptime:45+tick,sampled:tick,rx:tick*1250000,tx:tick*125000};
					break;
				}
				case 'settings': value = sim; break;
				case 'platformInfo': value = {board:'nradio,c8-660-64m',model:'RM520N-CN',firmware:'fixture',data_device:'wwan0',usb_driver:'qmi_wwan',usb_mode:'0',ims:'1,0',observed:now}; break;
				case 'adapterSettings': value = {at_port:'',ports:['/dev/ttyUSB2'],refresh_seconds:10}; break;
				case 'saveAdapter': value = args; break;
				case 'ttlStatus': value = fx.ttl; break;
				case 'setTtl': value = fx.ttl = {...args,active:args.enabled,device:'wwan0',reason:''}; break;
				case 'saveTrafficPlan': Object.assign(extras.traffic_plan,args); value = {plan:args}; break;
				case 'saveTrafficPolicy': Object.assign(extras.traffic_plan,args); value = args; break;
				case 'editTrafficUsage': value = {usage:{...extras.usage,used:Number(args.bytes)}}; break;
				case 'saveFailover': value = Object.assign(extras.settings,args); break;
				case 'forwardSettings': value = fx.forward; break;
				case 'saveNotifications': {
					const {clear, bot, password, secret, headers, ...kept} = args.forward, has = (key,typed) => (!!typed || fx.forward[key+'_set']) && !clear.includes(key);
					fx.forward = {...fx.forward,...kept,bot_set:has('bot',bot),password_set:has('password',password),secret_set:has('secret',secret),headers_set:has('headers',headers)};
					Object.assign(extras.settings,{notify_enabled:args.notify_enabled,notify_network:args.notify_network,notify_quota:args.notify_quota,
						webhook_configured:!args.clear_webhook && (!!args.webhook || extras.settings.webhook_configured)});
					value = {...extras.settings,forward:fx.forward};
					break;
				}
				case 'queueForwardTest': value = {ok:true,message:'测试已排队，请查看各渠道的投递日志'}; break;
				case 'clearForwardLog': extras.delivery_log = []; break;
				case 'atQuery': value = args.command === 'AT+CSQ' ? {output:'+CSQ: 31,99'} : args.command === 'AT+QSCAN=3,0' ? args.confirmed ? {scan:true} : {confirm:'全频扫描最长约三分钟，蜂窝数据可能短暂中断。'} : {error:'仅支持页面列出的只读 AT 查询'}; break;
				case 'redial': value = state.redial = {state:'queued',slot:'external',ok:true}; break;
				case 'redialStatus': value = state.redial; break;
				case 'extrasStatus': value = {...extras,sms_job:state.job}; break;
				case 'nat6Status': value = state.nat6; break;
				case 'setNat6':
					value = state.nat6 = {enabled:args.enabled,active:false,device:'',reason:args.enabled ? '等待蜂窝 IPv6 地址' : ''};
					break;
				case 'save': value = args.slot === sim.slot ? {applied:true} : {pending:args.slot}; Object.assign(sim,{internal_count:args.internal_count,auto_switch:args.auto_switch}); break;
				case 'saveProfile': value = {pending:args.slot}; break;
				case 'radio': value = {applied:1,radio:Object.assign(radio,args.mode ? {mode_pref:'LTE'} : {},args.lte ? {lte_band:args.lte} : {},args.nr ? {nr5g_band:args.nr} : {}),unverified:[]}; break;
				case 'radioReadback': value = radio; break;
				case 'setCellPersistence': radio.persistence = [args.enabled,args.enabled]; value = {verified:true}; break;
				case 'resetRadio': radio.locks = {lte:[],nr:[]}; value = {radio,unverified:[],skipped_bands:['nr5g_band']}; break;
				case 'cellLock': radio.locks = args.technology === 'unlock' ? {lte:[],nr:[]} : args.technology === 'lte' ? {lte:[{pci:args.pci,channel:args.channel}],nr:[]} : {lte:[],nr:[args]}; value = {verified:true,locks:radio.locks}; break;
				case 'cells': value = args.scan ? (state.scan = {state:'running'}) : {cells:[],rows:[]}; break;
				case 'scanStatus': value = state.scan; break;
				case 'smsArchives': value = args.mailbox ? {messages:[{token:'archive',number:'10000',date:'2026-11-28T10:00:00Z',message:'历史归档',local_only:true}]} : {archives:[{slot:'internal1',mailbox:'archive-id',latest:'2026-11-28',count:1}]}; break;
				case 'smsList': value = {slot:'external',mailbox:'fixture-mailbox',messages:state.messages}; break;
				case 'smsClearLocal': value = {ok:args.mailbox === 'fixture-mailbox'}; break;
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
				case 'saveWifi': Object.assign(opt.settings,{wifi_enabled:args.enabled,wifi_allow_dfs:args.allow_dfs}); Object.assign(insights.wifi,{enabled:args.enabled,allow_dfs:args.allow_dfs}); value = {settings:opt.settings}; break;
				case 'saveOptimizer': {
					const {cloud_token, clear_cloud_token, provider_api_key, clear_provider_api_key, ...saved} = args;
					Object.assign(opt.settings,saved,{cloud_token_configured:(!!cloud_token || opt.settings.cloud_token_configured) && !clear_cloud_token,
						provider_api_key_configured:(!!provider_api_key || opt.settings.provider_api_key_configured) && !clear_provider_api_key});
					value = {settings:opt.settings};
					break;
				}
				case 'optModels': value = {models:[{id:'deepseek-chat',name:'deepseek-chat'},{id:'deepseek-reasoner',name:'deepseek-reasoner'}],truncated:false}; break;
				case 'optTestModel': value = {ok:true,latency_ms:820,policy:{ttl_min:360,slots:[{hours:'00-24',prefer:['unlock']}],
					explain:'信息不足，保持自动选网'},usage:{input:900,output:120,cache_read:0}}; break;
				case 'optCommand': value = args.command === 'speedtest' ? {mbps:86.4} : args.command === 'diagnose' ? {text:'## iw reg get\ncountry 00: DFS-UNSET'} : {queued:args.command}; break;
				case 'placementStatus': value = {...wizard,live:sample()}; break;
				case 'placement': value = args.action === 'speedtest' ? {...wizard,mbps:268} : placement(args); break;
				}
			}
			else if (object === 'file' && method === 'list') value = {entries:[]};
			else if (object === 'file' && method === 'read' && msg.params[3].path === '/var/run/c8-cellular/opt-live')
				if (wizard.active && !state.offline) value = {data:JSON.stringify(sample())}; else code = 4;
		}
		return {jsonrpc:'2.0',id:msg.id,result:code ? [code] : [0,value]};
	}
	function sample() { return wizard.active ? {t:Date.now()/1000,score:wizard.score,rsrp:-92,sinr:12,tech:'NR5G',ant:{NR5G:[-86,-94,-103,-112]}} : {}; }
	fx.route = async function(req) {
		const url = new URL(req.request().url());
		assert.equal(url.hostname,'c8.test');
		const p = url.pathname;
		if (p === '/ubus/' || p.startsWith('/ubus/')) {
			if (state.offline) return req.abort();
			const msgs = req.request().postDataJSON();
			const json = Array.isArray(msgs) ? msgs.map(dispatch) : dispatch(msgs);
			if (msgs.params?.[2] === 'liveSignal' && state.delaySignal) {
				const delay = state.delaySignal;
				state.delaySignal = 0;
				await new Promise(resolve => setTimeout(resolve,delay));
			}
			return req.fulfill({json});
		}
		const target = resolve(p.replace(/^\/(cgi-bin\/luci\/)?/,''));
		if (target) return req.fulfill({contentType:'text/html; charset=utf-8',body:documentHTML(readonly,target[1],target[0])});
		let file;
		if (p.startsWith('/assets/')) file = installed[p.slice(8)] ? path.join(pkg,installed[p.slice(8)]) : path.join(resources,p.slice(8));
		if (p.startsWith('/theme/')) file = path.join(aurora || theme,p.slice(7));
		if (!file || !fs.existsSync(file)) return req.fulfill({status:404,body:'missing '+p});
		return req.fulfill({path:file,contentType:file.endsWith('.js')?'application/javascript; charset=utf-8':
			file.endsWith('.css')?'text/css; charset=utf-8':'application/octet-stream'});
	};
	return fx;
}

// Headlines are split into clauses at their commas, which shows up as a space in the accessible name.
const title = text => new RegExp('^'+text.replaceAll('，','，\\s*')+'$');
/* Every case gets its own router and browser context, so they run side by side. `ui` bundles the usual moves. */
const cases = {
	async home(ui) {
		const {page, state, fx, readonly} = ui, top = page.locator('.cu-home-top'), meters = page.locator('[data-meters]');
		await ui.go('home');
		await top.getByText('信号强，但干扰大',{exact:false}).waitFor();
		await top.getByRole('heading',{name:title('网络正常，2 台设备在用')}).waitFor();
		await meters.getByText('0 dB',{exact:true}).waitFor();              // SINR 0 is a value, not "missing"
		await page.locator('[data-down]').getByText('10.0 Mbps').waitFor();
		for (const text of ['验收客户端','300 / 50 Mbps',readonly ? 'QCI' : '9，网络下发','只建议，今天换过 2 次']) await page.getByText(text,{exact:true}).first().waitFor();
		await page.getByText('02:00:00:00:00:31',{exact:true}).waitFor();
		assert.equal(ui.called('modemIdentity').length,0);
		fx.extras.usage.hold = '周期额度';
		fx.extras.usage.used = 200*1073741824;
		await page.reload();
		await page.getByRole('heading',{name:title('流量用完，蜂窝已暂停')}).waitFor();
		await page.getByRole('link',{name:'提高额度'}).waitFor();
	},
	// A held reading may stay while the modem is busy, must vanish at once when the radio says otherwise, and never outlive 15 s.
	async signal(ui) {
		const {page, state} = ui, meters = page.locator('[data-meters]'), top = page.locator('.cu-home-top');
		await ui.go('home');
		await meters.getByText('−88 dBm').waitFor();
		state.radioState = 'busy';
		await page.waitForTimeout(2500);
		assert.match(await meters.innerText(), /−88/);
		state.faults.liveSignal = 'temporary';
		await page.waitForTimeout(1800);
		assert.match(await meters.innerText(), /−88/);
		delete state.faults.liveSignal;
		state.radioState = 'searching';
		await top.getByText('正在搜网',{exact:false}).waitFor({timeout:4000});
		assert.doesNotMatch(await top.innerText(), /88|信号强|5G SA|中国联通/);
		state.radioState = 'registered';
		await meters.getByText('−88 dBm').waitFor();
		state.fixedStamp = Math.floor(Date.now()/1000);          // the router keeps answering with one old sample
		await page.waitForTimeout(3000);
		await top.getByText('等待信号更新',{exact:false}).waitFor({timeout:18000});
		assert.doesNotMatch(await top.innerText(), /88|信号强|5G SA/);
		delete state.fixedStamp;
		await meters.getByText('−88 dBm').waitFor();
		state.delaySignal = 8500;                                // one stuck read must not freeze the next ones
		await page.waitForTimeout(500);
		const before = ui.called('liveSignal').length;
		await page.waitForTimeout(8500);
		assert.ok(ui.called('liveSignal').length > before);
		assert.match(await meters.innerText(), /−88/);
	},
	async sim(ui) {
		const {page, state, fx, readonly} = ui;
		await ui.go('cellular/simcard');                         // old address
		await page.getByRole('heading',{name:title('正在用外置 SIM，内置 SIM 1 昨天还能用')}).waitFor();
		if (readonly) { assert.ok(await ui.button('改用这张卡').isDisabled()); return; }
		await ui.button('拨号设置').first().click();
		const apn = page.getByLabel('APN'), save = ui.dialog.getByRole('button',{name:'保存',exact:true});
		assert.equal(await apn.inputValue(),'test.example');
		await apn.fill('bad apn');
		await save.click();
		await ui.dialog.getByText(/APN 只能用/).waitFor();
		assert.equal(ui.called('saveProfile').length,0);
		await apn.fill('new.example');
		await save.click();
		assert.deepEqual(await ui.latest('saveProfile'),{slot:'external',apn:'new.example',pdp:'ipv4v6',auth:'inherit',username:'',password:''});
		await ui.toast(/连不上会恢复原来的/);
		await page.getByRole('switch',{name:'掉线时自动换卡'}).or(page.getByLabel('掉线时自动换卡')).check();
		assert.deepEqual(await ui.latest('save'),{slot:'external',apn:'test.example',pdp:'ipv4v6',internal_count:1,auto_switch:true,quota_mib:-1,cycle_day:-1});
		await ui.click('改用这张卡');
		await ui.accept('改用');
		assert.deepEqual(await ui.latest('save',2),{slot:'internal1',apn:'card1.example',pdp:'ip',internal_count:1,auto_switch:true,quota_mib:-1,cycle_day:-1});
		await page.getByRole('heading',{name:'正在换到内置 SIM 1'}).waitFor();
		Object.assign(fx.status,{active:'internal1',sim:'SIM PIN',up:false});     // a locked card must be unlockable while it is on trial
		await page.getByLabel('输入这张卡的 PIN').waitFor({timeout:14000});
		Object.assign(fx.status,{sim:'READY',up:true});
		fx.sim.slot = fx.status.active = 'internal1';
		await ui.toast('已换到内置 SIM 1',14000);
		await ui.click('查看');
		await ui.dialog.getByText('490154203237518').waitFor();
		await ui.dialog.getByRole('button',{name:'好了'}).click();
		// After a failover the card in use is not the preferred one; saving a switch must not go back to the dead card.
		fx.sim.slot = 'external';
		await page.reload();
		await page.getByLabel('掉线时自动换卡').uncheck();
		await ui.accept('保存');
		assert.deepEqual([ui.called('save').at(-1)[1].slot,ui.called('save').at(-1)[1].auto_switch],['internal1',false]);
		fx.status.sim = 'SIM PIN';
		fx.status.up = false;
		await page.reload();
		state.faults.pin = 'SIM 未请求 PIN';
		await page.getByLabel('输入这张卡的 PIN').fill('1234');
		await ui.click('解锁');
		await ui.toast('SIM 未请求 PIN');
		assert.equal(await page.getByLabel('输入这张卡的 PIN').inputValue(),'');
	},
	async modem(ui) {
		const {page, state, fx, readonly} = ui;
		await ui.go('cellular/device');
		await page.getByRole('heading',{name:title('模组运行正常，47 °C')}).waitFor();
		await page.getByText('qmi_wwan',{exact:true}).waitFor();
		const row = page.getByRole('listitem').filter({hasText:'诊断文件'});
		const [diagnostic] = await Promise.all([page.waitForEvent('download'),row.getByRole('button',{name:'下载'}).click()]);
		assert.equal(JSON.parse(fs.readFileSync(await diagnostic.path(),'utf8')).board,'nradio,c8-660');
		if (readonly) { for (const name of ['关闭模组','重新拨号','修改']) assert.ok(await ui.button(name).isDisabled(),name); return; }
		state.scan = {state:'done',cells:['+QSCAN: "NR5G",460,01,627264,529,-46,-11,71,1'],rows:[]};
		const [cells] = await Promise.all([page.waitForEvent('download'),page.getByRole('listitem').filter({hasText:'小区数据'}).getByRole('button',{name:'下载'}).click()]);
		assert.deepEqual(JSON.parse(fs.readFileSync(await cells.path(),'utf8')).scan.cells,state.scan.cells);
		await ui.click('重新拨号');
		await ui.accept('重新拨号');
		await ui.latest('redial');
		state.redial = {state:'done',slot:'external',ipv4:true,ipv6:true};
		await ui.toast('拨号成功，拿到了 IPv4 和 IPv6 地址',9000);
		await ui.click('重新拨号');
		await ui.accept('重新拨号');
		await ui.latest('redial',2);
		state.redial = {state:'failed',slot:'external',error:'没有取得地址'};
		await ui.toast('重新拨号没有成功：没有取得地址',9000);
		await ui.click('修改');
		await ui.dialog.getByText('490154203237518').waitFor();
		await page.getByLabel('新的 IMEI').fill('490154203237519');
		await ui.click('写入模组');
		await ui.dialog.getByText('最后一位校验不对，检查有没有抄错').waitFor();
		assert.equal(ui.called('setModemField').length,0);
		await page.getByLabel('新的 IMEI').fill('356938035643809');
		await ui.click('写入模组');
		assert.deepEqual(await ui.latest('setModemField'),{field:'imei',previous:'490154203237518',value:'356938035643809'});
		await ui.toast('模组已确认写入');
		const ims = page.getByRole('group',{name:'IMS 注册'});
		await ims.getByRole('button',{name:'关闭'}).click();
		await ui.dialog.getByRole('button',{name:'取消'}).click();
		assert.equal(await ims.getByRole('button',{name:'开启'}).getAttribute('aria-pressed'),'true');
		await page.getByLabel('页面刷新间隔').selectOption('15');
		assert.deepEqual(await ui.latest('saveAdapter'),{at_port:'',refresh_seconds:15});
		await ui.click('关闭模组');
		await ui.accept('关闭');
		assert.equal((await ui.latest('power')).enabled,false);
		await page.getByRole('heading',{name:title('模组已关闭，蜂窝网停用中')}).waitFor();
		// A dead modem still gets a fresh report, only without a model; a scanning one goes quiet on purpose.
		Object.assign(fx.status,{model:'',up:false,sim:null,active:null});
		await page.reload();
		await page.getByRole('heading',{name:'模组没有响应'}).waitFor();
		await ui.button('断电重启模组').waitFor();
		state.scan = {state:'running'};
		await page.reload();
		await page.getByRole('heading',{name:'模组正在扫描附近的小区'}).waitFor();
	},
	async locks(ui) {
		const {page, state, fx, readonly} = ui, main = page.locator('[data-spectrum]');
		await ui.go('cellular/locks');
		await page.getByRole('heading',{name:/^已锁定 n78/}).waitFor();
		if (readonly) { assert.ok(await ui.button('只解除小区锁定').isDisabled()); assert.ok(await page.getByRole('button',{name:'LTE B41，2600 MHz'}).isDisabled()); return; }
		const b41 = page.getByRole('button',{name:'LTE B41，2600 MHz'});
		await b41.click();
		await page.getByText('允许 LTE B41。会断网几秒',{exact:true}).waitFor();
		await ui.click('撤销');
		assert.equal(await b41.getAttribute('aria-pressed'),'false');
		await b41.click();
		await main.getByRole('button',{name:'仅 LTE',exact:true}).click();
		await ui.click('应用');
		assert.deepEqual(await ui.latest('radio'),{mode:'lte',roam:'',lte:'1:3:8:41',nr:'',nsa:''});
		await ui.toast('模组已确认');
		await page.getByLabel('重启后保留小区锁定').check();
		await ui.click('应用');
		assert.deepEqual(await ui.latest('setCellPersistence'),{enabled:true});
		assert.equal(ui.called('radio').length,1);
		// An NR neighbour comes without its subcarrier spacing: ask instead of guessing.
		await page.getByRole('listitem').filter({hasText:'信道 428910'}).getByRole('button',{name:'锁定'}).click();
		await ui.dialog.getByText(/还差子载波间隔/).waitFor();
		assert.equal(await ui.dialog.getByLabel('子载波间隔').inputValue(),'15');
		assert.equal(ui.called('cellLock').length,0);
		await ui.accept('锁定');
		assert.deepEqual(await ui.latest('cellLock'),{technology:'nr',pci:660,channel:428910,scs:15,band:1});
		await page.getByRole('heading',{name:/^已锁定 n1\s·\s660/}).waitFor();
		await page.getByRole('listitem').filter({hasText:'信道 1850'}).getByRole('button',{name:'锁定'}).click();
		await ui.accept('锁定');
		assert.deepEqual(await ui.latest('cellLock',2),{technology:'lte',pci:36,channel:1850,scs:0,band:0});
		await ui.click('扫描更多');
		await ui.accept('开始扫描');
		assert.equal((await ui.latest('cells')).scan,true);
		await page.getByText('正在扫描，最长约 3 分钟，期间可能断网。').waitFor();
		state.scan = {state:'done',cells:[],rows:[{technology:'NR5G',channel:504990,pci:214,operators:['46000'],rsrp:-90,rsrq:-11}]};
		await page.getByText('中国移动，信道 504990').waitFor();
		await page.getByText('别家运营商',{exact:true}).waitFor();
		await ui.click('再扫一次');
		await ui.accept('开始扫描');
		await ui.latest('cells',2);
		state.scan = {state:'failed',error:'模组没有回应'};
		await page.getByText('上次扫描没有成功：模组没有回应').waitFor();
		assert.ok(await ui.button('扫描更多').isEnabled());
		await ui.click('手动填写');
		await ui.dialog.getByRole('button',{name:'4G',exact:true}).click();
		await ui.dialog.getByLabel('PCI').fill('0');
		await ui.dialog.getByLabel('信道').fill('1200');
		await ui.accept('锁定');
		assert.deepEqual(await ui.latest('cellLock',3),{technology:'lte',pci:0,channel:1200,scs:0,band:0});
		await ui.click('只解除小区锁定');
		await ui.accept('解除');
		assert.equal((await ui.latest('cellLock',4)).technology,'unlock');
		await page.getByRole('heading',{name:title('没有锁定小区，由模组自己选')}).waitFor();
		await ui.click('频段和模式也恢复默认');
		await ui.accept('恢复默认');
		await ui.latest('resetRadio');
		await ui.toast('没有原始列表，保留了5G SA 频段');
	},
	async optimizer(ui) {
		const {page, state, fx, readonly} = ui;
		await ui.go('cellular/optimizer');
		await page.getByRole('heading',{name:/^正在用 n78\s·\s529，\s*再确认 1 次就建议换到 n1\s·\s660$/}).waitFor();
		await page.getByText('82%',{exact:true}).waitFor();
		await page.getByText('已确认 2 次，共需 3 次').waitFor();
		await page.getByText('不在勿扰时段',{exact:true}).waitFor();
		const tab = name => page.getByRole('navigation',{name:'智能优化'}).getByRole('link',{name}).click();
		await tab('判断依据');
		assert.match(page.url(), /#why$/);
		await page.getByText('断网率',{exact:true}).waitFor();
		await page.getByText('Ping 明细').click();
		await page.getByText('收到 0 / 3 包',{exact:true}).waitFor();
		await page.getByRole('button',{name:'看原文'}).first().click();
		await ui.dialog.getByText(/"kpi_15m"/).waitFor();
		await ui.dialog.getByText(/没有卡号、IMSI 或 IMEI/).waitFor();
		await ui.dialog.getByRole('button',{name:'好了'}).click();
		await tab('无线信道');
		await page.getByRole('heading',{name:/^没有打开/}).waitFor();
		if (readonly) { assert.ok(await page.getByLabel('检查 Wi‑Fi 信道').isDisabled()); await tab('设置'); assert.ok(await page.getByLabel('要好多少才换').isDisabled()); return; }
		await page.getByLabel('检查 Wi‑Fi 信道').check();
		assert.deepEqual(await ui.latest('saveWifi'),{enabled:true,allow_dfs:false});
		await page.getByRole('heading',{name:/^5\sGHz 信道\s149 更空，\s*满 6 小时后再换$/}).waitFor();
		await ui.click('立即扫描');
		assert.deepEqual(await ui.latest('optCommand'),{command:'wifi_scan',country:''});
		await page.getByLabel('地区').selectOption('JP');
		await ui.dialog.getByRole('button',{name:'取消'}).click();
		assert.equal(await page.getByLabel('地区').inputValue(),'CN');
		await page.getByLabel('地区').selectOption('JP');
		await ui.accept('改地区');
		assert.deepEqual(await ui.latest('optCommand',2),{command:'wifi_country',country:'JP'});
		await ui.click('诊断信息');
		await ui.dialog.getByText(/DFS-UNSET/).waitFor();
		await ui.dialog.getByRole('button',{name:'关闭',exact:true}).last().click();
		await tab('设置');
		await page.getByLabel('要好多少才换').fill('20');
		assert.ok(await page.getByLabel('提供商').isHidden());
		await page.getByLabel('启用',{exact:true}).check();
		await page.getByLabel('提供商').selectOption('deepseek');
		await page.getByText('接口地址与高级选项').click();
		assert.equal(await page.getByLabel('接口地址').inputValue(),'https://api.deepseek.com/v1');
		const key = page.getByLabel('API 密钥');
		await key.fill('sk-test');
		await ui.click('看有哪些');
		assert.deepEqual(await ui.latest('optModels'),{protocol:'openai_chat_completions',base_url:'https://api.deepseek.com/v1',api_key:'sk-test'});
		await page.getByLabel('可用的模型').selectOption('deepseek-reasoner');
		await ui.click('测试连接');
		await page.getByText(/信息不足，保持自动选网/).waitFor();
		assert.deepEqual(await ui.latest('optTestModel'),{protocol:'openai_chat_completions',base_url:'https://api.deepseek.com/v1',model:'deepseek-reasoner',api_key:'sk-test',json_mode:'prompt',effort:''});
		await ui.click('保存设置');
		const saved = {mode:'suggest',decision_minutes:5,min_dwell_minutes:45,gain_percent:20,quiet_hours:'',speedtest_url:'',speedtest_daily_mb:300,cloud_enabled:true,cloud_mode:'direct',cloud_url:'',cloud_token:'',
			clear_cloud_token:false,provider_protocol:'openai_chat_completions',provider_base_url:'https://api.deepseek.com/v1',provider_model:'deepseek-reasoner',provider_api_key:'sk-test',clear_provider_api_key:false,provider_json_mode:'prompt',provider_effort:''};
		assert.deepEqual(await ui.latest('saveOptimizer'),saved);
		await ui.toast('已保存');
		assert.equal(await key.inputValue(),'');
		assert.equal(await key.getAttribute('placeholder'),'已保存，留空则保留');
		// The stored key belongs to DeepSeek and must not be sent to anyone else.
		await page.getByLabel('提供商').selectOption('kimi');
		await ui.click('测试连接');
		await ui.toast(/要重新填 API 密钥/);
		assert.equal(ui.called('optTestModel').length,1);
		await ui.click('保存设置');
		await ui.toast(/要重新填 API 密钥/);
		assert.equal(ui.called('saveOptimizer').length,1);
		await page.getByLabel('保存时清除已存的密钥').check();
		await ui.click('看有哪些');
		await ui.toast(/要重新填 API 密钥/);
		assert.equal(ui.called('optModels').length,1);
		await ui.click('撤销');
		assert.equal(await page.getByLabel('接口地址').inputValue(),'https://api.deepseek.com/v1');
		const mode = page.getByRole('group',{name:'工作模式'});
		await mode.getByRole('button',{name:'自动'}).click();
		await ui.dialog.getByRole('button',{name:'取消'}).click();
		assert.equal(await mode.getByRole('button',{name:'只建议'}).getAttribute('aria-pressed'),'true');
		await mode.getByRole('button',{name:'自动'}).click();
		await ui.accept('改成自动');
		assert.deepEqual(await ui.latest('saveOptimizer',2),{...saved,mode:'auto',provider_api_key:''});
		await tab('运行');
		await ui.click('解除小区锁定，并暂停 24 小时');
		await ui.accept('解除并暂停');
		assert.deepEqual(await ui.latest('optCommand',4),{command:'release',country:''});
	},
	async placement(ui) {
		const {page, state, fx, readonly} = ui, step = name => page.locator('.cu-flow[data-step="'+name+'"]').waitFor({timeout:32000});
		await ui.go('cellular/placement');
		await page.getByRole('heading',{name:'给 C8 找个信号最好的位置'}).waitFor();
		if (readonly) { assert.ok(await ui.button('开始').isDisabled()); return; }
		await page.getByText('天线与指南针').click();
		assert.ok(await page.getByLabel('用手机指南针').isDisabled());   // plain HTTP
		await ui.click('开始');
		await step('turn');
		await page.waitForTimeout(3000);
		fx.wizard.score = 50;
		await step('aim');
		assert.deepEqual(ui.called('placement').map(([,a]) => a.action),['start','rotate_start','rotate_stop']);
		await page.getByRole('heading',{name:'转到四点钟方向'}).waitFor();
		await ui.click('转好了，去比位置');
		await page.getByRole('heading',{name:'先记下现在这里'}).waitFor();
		await ui.click('电视柜');
		await step('result');
		assert.deepEqual(await ui.latest('placement',4),{action:'spot',label:'电视柜',turns:1,headings:[]});
		await page.getByRole('heading',{name:title('起点记好了，41 分')}).waitFor();
		await ui.click('再去下一处');
		await page.locator('[data-than]').getByText('比电视柜高').waitFor();
		// Losing the C8 must neither end the wizard nor lose the spots already measured.
		state.offline = true;
		await page.getByRole('heading',{name:'和 C8 断开了'}).waitFor({timeout:15000});
		state.offline = false;
		Object.assign(fx.wizard,{active:false,session:{},spots:[],scores:[64.4]});   // power was cut: its memory is gone
		await step('spots');
		await ui.latest('placement',5);
		await page.getByRole('button',{name:'停在这里，测 10 秒'}).click();
		await page.getByRole('heading',{name:title('测好了，这里是哪')}).waitFor({timeout:14000});
		await ui.click('阳台');
		await page.getByRole('heading',{name:title('阳台更好，高 23 分')}).waitFor();
		assert.equal(await page.locator('.cu-plot li').count(),2);
		// Logging in again after the outage reloads the page; the spots must still be there.
		Object.assign(fx.wizard,{active:false,session:{},spots:[]});
		await page.reload();
		await step('spots');
		assert.equal(await page.locator('.cu-plot li').count(),2);
		await page.locator('[data-than]').getByText('比阳台低').waitFor();
		fx.wizard.score = 64;
		await page.getByRole('button',{name:'够了，用阳台'}).click();
		await ui.click('放好了');
		await page.getByRole('heading',{name:title('放好了，就在阳台')}).waitFor();
		await ui.click('测速');
		await page.getByText('268 Mbps').waitFor();
		await ui.click('完成');
		await ui.button('开始').waitFor();
		assert.equal(ui.called('placement').at(-1)[1].action,'stop');
	},
	// The ten minutes may end while the last screen is still open; comparing more spots then needs a new session.
	async late(ui) {
		const {page, fx} = ui, now = Date.now()/1000;
		Object.assign(fx.wizard,{active:true,session:{started:now-590,until:now+12},score:64,spots:[{label:'电视柜',score:41,sigma:1},{label:'阳台',score:64.4,sigma:1}]});
		await ui.go('cellular/placement');
		await ui.click('够了，用阳台');
		await ui.click('放好了');
		await page.getByRole('heading',{name:title('放好了，就在阳台')}).waitFor();
		await page.locator('[data-speed]').getByText('—').waitFor({timeout:16000});
		await ui.click('再比几个地方');
		assert.equal((await ui.latest('placement')).action,'start');
		await page.locator('[data-than]').getByText('和阳台').waitFor();
		assert.equal(await page.locator('.cu-plot li').count(),2);
	},
	async sms(ui) {
		const {page, state, readonly} = ui, small = page.viewportSize().width <= 720;
		await ui.go('cellular/sms');
		if (readonly) {
			await page.locator('.cu-blank:visible').getByText('读收件箱要管理员账号').waitFor();
			assert.equal(ui.called('smsList').length,0);
			return;
		}
		const open = async name => { await page.locator('.cu-talks').getByRole('button',{name}).click(); };
		await open(/106980095188/);
		await page.locator('.cu-bub .cu-code').getByText('482913').waitFor();
		if (small) await ui.click('返回会话列表');
		await open(/中国联通/);
		await page.locator('.cu-bub').getByText(/<img src=x onerror=/).waitFor();
		assert.equal(await page.locator('.cu-bub img').count(),0);
		assert.equal(await page.evaluate(() => window.injected),undefined);
		const draft = page.getByLabel('短信内容');
		await draft.fill('test message');
		state.faults.smsSend = '提交结果尚未确认';
		await ui.click('发送');
		await ui.toast('提交结果尚未确认');
		const first = (await ui.latest('smsSend')).request_id;
		assert.match(first,/^[0-9a-f]{32}$/);
		assert.equal(await draft.inputValue(),'test message');
		delete state.faults.smsSend;
		await ui.click('发送');
		assert.deepEqual(await ui.latest('smsSend',2),{number:'10010',message:'test message',request_id:first});
		await page.getByText('正在排队',{exact:true}).waitFor();
		assert.equal(await draft.inputValue(),'');
		if (small) await ui.click('返回会话列表');
		state.messages = [2,3,4,5].map(i=>({index:i,indices:i === 4 ? [4,1] : [i],token:'token-'+i,number:'10010',date:'2026-12-0'+i+'T08:00:00Z',message:'短信 '+i}));
		await page.reload();
		await ui.click('管理');
		await page.getByText('短信 2',{exact:true}).click();
		await page.getByText('短信 4',{exact:true}).click();
		await page.getByText('已选 2 条').waitFor();
		await ui.click('删除');
		await ui.accept('删除');
		assert.deepEqual((await ui.latest('smsDeleteBatch')).items,[{index:4,token:'token-4'},{index:2,token:'token-2'}]);
		await ui.toast('已删除 2 条');
		assert.deepEqual(state.messages.map(m=>m.index),[3,5]);
		await ui.click('完成');
		state.job = {id:'lost',state:'uncertain',total:2,sent:1};
		await page.reload();
		await page.getByText('最近发的一条：不确定有没有发出去，先问问对方再重发，2 段发出了 1 段').waitFor();
		await page.getByLabel('短信来源').selectOption('archive-id');
		await open(/中国电信/);
		await page.locator('.cu-bub').getByText('历史归档').waitFor();
		assert.equal(await page.getByLabel('短信内容').count(),0);
		assert.equal(await ui.button('管理').count(),0);
	},
	async forward(ui) {
		const {page, state, fx, readonly} = ui, way = name => page.locator('.cu-ways li').filter({hasText:name});
		await ui.go('cellular/sms-forward');
		await page.getByRole('heading',{name:/^现在不转发/}).waitFor();
		if (readonly) { assert.ok(await page.getByLabel('转发新短信',{exact:true}).isDisabled()); return; }
		// Settings that were never read must not be replaced by defaults.
		state.faults.forwardSettings = '暂时读不到';
		await page.reload();
		assert.ok(await page.locator('[data-do="rules"]').isDisabled());
		await page.getByLabel('转发新短信',{exact:true}).click();
		await ui.toast(/还没读到路由器上的设置/);
		assert.equal(ui.called('saveNotifications').length,0);
		delete state.faults.forwardSettings;
		await page.reload();
		await way('Webhook').getByRole('button',{name:'设置'}).click();
		assert.equal(await ui.dialog.getByLabel('正文',{exact:true}).inputValue(),'{"msg_type":"text","content":{"text":"{message}"}}');
		await ui.dialog.getByLabel('地址').fill('http://hook.example/x');
		await ui.dialog.getByRole('button',{name:'保存',exact:true}).click();
		await ui.dialog.getByText('地址要以 https:// 开头').waitFor();
		await ui.dialog.getByLabel('地址').fill('https://hook.example/x');
		await ui.dialog.getByRole('button',{name:'保存',exact:true}).click();
		let saved = await ui.latest('saveNotifications');
		assert.equal(saved.webhook,'https://hook.example/x');
		assert.deepEqual([saved.forward.fmt,saved.forward.expect,saved.forward.webhook_on,saved.forward.bot,saved.forward.clear],['json','code=0',true,'',[]]);
		await ui.toast('Webhook 已保存');
		assert.ok(await page.evaluate(() => !document.body.innerText.includes('hook.example')));
		await page.getByLabel('转发新短信',{exact:true}).check();
		assert.equal((await ui.latest('saveNotifications',2)).notify_enabled,true);
		await page.getByRole('heading',{name:'新短信会发到飞书'}).waitFor();
		await page.getByLabel('断网和恢复时也提醒').check();
		assert.equal((await ui.latest('saveNotifications',3)).notify_network,true);
		await page.getByRole('listitem').filter({hasText:'转发哪些短信'}).getByRole('button',{name:'修改'}).click();
		await page.getByLabel('只转发这些号码').fill('106*');
		await page.getByLabel('忽略这些号码').fill('10699');
		await page.getByLabel('正文里要有这些词之一').fill('验证码');
		await ui.accept('保存');
		saved = (await ui.latest('saveNotifications',4)).forward;
		assert.deepEqual([saved.allow,saved.deny,saved.keywords,saved.chat],['106*','10699','验证码','@example_old']);
		await page.getByText('只转发 106*，除了 10699，正文要有 验证码').waitFor();
		// Dropping the address has to switch off everything that needs it, or the backend would refuse.
		await way('Webhook').getByRole('button',{name:'修改'}).click();
		await ui.dialog.getByRole('button',{name:'清除地址和密钥'}).click();
		await ui.dialog.getByText(/Webhook 转发、断网提醒会一起停用/).waitFor();
		await ui.accept('清除');
		saved = await ui.latest('saveNotifications',5);
		assert.deepEqual([saved.clear_webhook,saved.notify_enabled,saved.notify_network,saved.notify_quota,saved.forward.webhook_on,saved.forward.clear],[true,false,false,false,false,['secret','headers']]);
		await page.getByRole('heading',{name:/^现在不转发/}).waitFor();
		await ui.button('清空').click();
		await ui.accept('清空');
		await ui.latest('clearForwardLog');
		await page.getByText('还没有记录').waitFor();
	},
	async traffic(ui) {
		const {page, state, fx, readonly} = ui;
		await ui.go('cellular/traffic');
		await page.getByRole('heading',{name:/^用了 80 GiB，\s*照这样到期末约 .*够用$/}).waitFor();
		await page.getByText(/现场测试套餐，还有 10 天重新计/).waitFor();
		await page.getByText('逐日明细').click();
		assert.equal(await page.locator('[data-table] tr').count(),30);
		await page.getByRole('link',{name:'套餐与限额'}).click();
		const quota = page.getByLabel('每期额度');
		await quota.waitFor();
		assert.equal(await quota.inputValue(),'200');
		if (readonly) { assert.ok(await quota.isDisabled()); assert.ok(await ui.button('清空全部流量记录').isDisabled()); return; }
		await page.getByText('提醒要先设置 Webhook').waitFor();
		await page.getByRole('group',{name:'常用额度'}).getByRole('button',{name:'300'}).click();
		await page.getByRole('group',{name:'哪些算流量'}).getByRole('button',{name:'只算下载'}).click();
		await page.getByLabel('用到多少先提醒').fill('80');
		await ui.click('保存设置');
		assert.deepEqual(await ui.latest('saveTrafficPlan'),{name:'现场测试套餐',daily_quota_mib:10240,quota_mib:307200,cycle_day:1});
		assert.deepEqual(await ui.latest('saveTrafficPolicy'),{mode:'rx',warn:80,daily_cut:false,cycle_cut:false});
		await ui.toast('已保存');
		assert.ok(await ui.button('保存设置').isHidden());
		await page.getByLabel('一期用完就暂停蜂窝数据').check();
		await ui.click('保存设置');
		await ui.accept('保存');
		assert.equal((await ui.latest('saveTrafficPolicy',2)).cycle_cut,true);
		assert.equal(ui.called('saveTrafficPlan').length,1);
		await page.getByLabel('运营商说这期用了').fill('0.5');
		await ui.click('按这个校准');
		assert.deepEqual(await ui.latest('editTrafficUsage'),{operation:'calibrate',bytes:'536870912',cycle:fx.extras.usage.cycle_start,mode:'total'});
		await ui.toast('本期已校准为 0.5 GiB');
	},
	async exit(ui) {
		const {page, state, fx, readonly} = ui, nat = page.locator('[data-f="nat"]'), save = () => ui.click('保存设置');
		await ui.go('cellular/ttl');
		await page.getByRole('heading',{name:title('现在走蜂窝上网，有线没有接上')}).waitFor();
		if (readonly) {
			assert.ok(await nat.isChecked());
			assert.ok(await nat.isDisabled());
			await page.getByText('已生效，在 wwan0 上').waitFor();
			return;
		}
		await nat.check();
		state.faults.setNat6 = '规则验证失败';
		await save();
		await ui.toast('规则验证失败');
		assert.equal(state.nat6.enabled,false);
		assert.ok(await ui.button('保存设置').isVisible());
		delete state.faults.setNat6;
		await save();
		assert.equal((await ui.latest('setNat6',2)).enabled,true);
		await page.getByText('已打开，等待蜂窝 IPv6 地址').waitFor();
		await page.getByRole('group',{name:'一起设成'}).getByRole('button',{name:'65'}).click();
		assert.ok(await page.locator('[data-f="ttl"]').isChecked());
		await page.getByLabel('IPv6 跳数').fill('0');
		await save();
		assert.deepEqual(await ui.latest('setTtl'),{enabled:true,ttl:65,hop_limit:0});
		assert.equal(ui.called('setNat6').length,2);
		await page.locator('.cu-exit').getByText('TTL 65').waitFor();
		await page.getByLabel('自动切换').check();
		await save();
		assert.deepEqual(await ui.latest('saveFailover'),{failover:true,probe:'1.1.1.1'});
		assert.equal(ui.called('saveExtras').length,0);
	},
	async at(ui) {
		const {page, readonly} = ui, command = page.getByLabel('AT 命令'), log = page.getByRole('log');
		await ui.go('cellular/at');
		await command.waitFor();
		if (readonly) { assert.ok(await command.isDisabled()); assert.ok(await ui.button('发送').isDisabled()); return; }
		await page.getByRole('button',{name:/^信号强度/}).click();
		await log.getByText(/CSQ: 31,99/).waitFor();
		assert.deepEqual(await ui.latest('atQuery'),{command:'AT+CSQ',confirmed:false});
		await command.fill('AT+CFUN=0');
		await ui.click('发送');
		await log.getByText(/仅支持页面列出/).waitFor();
		await command.press('ArrowUp');
		await command.press('ArrowUp');
		assert.equal(await command.inputValue(),'AT+CSQ');
		await command.fill('AT+QSCAN=3,0');
		await command.press('Enter');
		await ui.dialog.getByText('全频扫描最长约三分钟，蜂窝数据可能短暂中断。').waitFor();
		await ui.dialog.getByRole('button',{name:'取消'}).click();
		await log.getByText('已取消').waitFor();
		assert.equal(ui.called('atQuery').at(-1)[1].confirmed,false);
		ui.state.scan = {state:'failed',error:'模组拒绝指令'};
		await command.fill('AT+QSCAN=3,0');
		await command.press('Enter');
		await ui.accept('继续');
		await log.getByText('模组拒绝指令').waitFor();
		await ui.click('清屏');
		assert.equal(await log.innerText(),'');
	},
	// Every menu entry and every old address opens, names itself, fits the screen and keeps its controls readable.
	async pages(ui) {
		const {page} = ui;
		const titles = {optimizer:'智能优化',locks:'网络锁定',placement:'给 C8 找个信号最好的位置',sim:'SIM 卡',sms:'短信',traffic:'流量',advanced:'高级设置'};
		assert.deepEqual(Object.keys(menu).filter(key => /^admin\/cellular\/[^/]+$/.test(key) && menu[key].title).map(key => key.split('/').at(-1)),Object.keys(titles));
		for (const key of Object.keys(menu).filter(key => key.startsWith('admin/cellular/') && menu[key].action.path !== 'admin/home')) {
			await page.goto('http://c8.test/'+key);
			const [target] = resolve(key), group = target.split('/')[2];
			await page.getByRole('heading',{name:titles[group],exact:true,level:1}).waitFor();
			if (target.split('/').length > 3) {
				assert.equal(await page.locator('.cu-tabs [aria-current="page"]').getAttribute('href'),'/cgi-bin/luci/'+target,key);
				assert.ok(await page.locator('#tabmenu').isHidden(),key+' draws two rows of tabs');
			}
			assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),key+' overflows');
			if (await page.locator('.cu-switch input:visible').count()) {
				const rect = await page.locator('.cu-switch input:visible').first().boundingBox();
				assert.deepEqual([rect.width,rect.height],[38,22],key+' switch size');
			}
			if (ui.readonly) assert.equal(await page.locator('[data-w]:enabled').count(),0,key+' has a live control for a read-only account');
		}
		await page.goto('http://c8.test/admin/network/c8cell');
		await page.getByRole('heading',{name:/^网络正常/}).waitFor();
	}
};
const adminOnly = ['signal','late'];

async function run(browser, name, readonly) {
	const context = await browser.newContext({viewport:{width:Number(process.env.C8_WIDTH) || 390,height:844},acceptDownloads:true});
	const page = await context.newPage(), fx = fixture(readonly), {state, route} = fx, errors = [];
	page.setDefaultTimeout(10000);
	page.on('pageerror',e=>errors.push(e.message));
	page.on('console',m=>{ if (m.type() === 'error' && !state.offline && !/Failed to load resource|ERR_FAILED/.test(m.text())) errors.push(m.text()); });
	await context.route('**/*',route);
	const called = method => state.called.filter(([m])=>m===method), dialog = page.locator('dialog[open]');
	const ui = {page, fx, state, readonly, called, dialog,
		go:path => page.goto('http://c8.test/admin/'+path),
		button:name => page.getByRole('button',{name,exact:true}),
		click:name => page.getByRole('button',{name,exact:true}).click(),
		toast:(text,timeout) => page.locator('.cu-toast').getByText(text).waitFor({timeout}),
		async accept(name) { await dialog.getByRole('button',{name,exact:true}).last().click(); await dialog.waitFor({state:'detached'}); },
		async latest(method, count=1) {
			for (let i=0;i<150 && called(method).length<count;i++) await new Promise(r=>setTimeout(r,30));
			assert.ok(called(method).length >= count,method+' did not run');
			return called(method).at(-1)[1];
		}};
	try {
		await cases[name](ui);
		if (readonly) assert.deepEqual(state.called.filter(([method]) => write.includes(method)),[],'read-only account used a write method');
		assert.deepEqual(errors,[]);
		assert.deepEqual(state.invalid,[]);
	} catch(e) {
		console.error('FAIL',name,readonly ? 'read-only' : 'admin','\nBrowser errors:',errors,'Page text:',(await page.locator('body').innerText().catch(() => '')).slice(-1200));
		throw e;
	} finally { await context.close(); }
}
module.exports = {fixture, resolve, menu, chromium};
if (require.main === module) (async()=>{
	const only = process.argv.slice(2);
	const jobs = Object.keys(cases).filter(name => !only.length || only.includes(name)).flatMap(name => adminOnly.includes(name) ? [[name,false]] : [[name,false],[name,true]]);
	const total = jobs.length, failed = [];
	const browser=await chromium.launch({headless:true,...(process.env.C8_CHROME ? {executablePath:process.env.C8_CHROME} : {})});
	try {
		await Promise.all(Array.from({length:6},async () => { for (let job; (job = jobs.shift());) await run(browser,...job).catch(e => failed.push(e)); }));
	} finally { await browser.close(); }
	for (const e of failed) console.error(e);
	console.log(failed.length ? 'FAIL: '+failed.length+' of '+total : 'PASS: '+total+' LuCI page scenarios, admin and read-only');
	process.exitCode = failed.length ? 1 : 0;
})();
