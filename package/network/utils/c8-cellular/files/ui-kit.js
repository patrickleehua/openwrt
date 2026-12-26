'use strict';
'require baseclass';
'require ui';

// Hardware-neutral LuCI presentation helpers. Callers own acquisition, RPC and permissions.
const tones = new Set(['neutral', 'success', 'info', 'warning', 'danger']);
const buttonStyles = {
	__proto__: null,
	normal: 'cbi-button-neutral',
	apply: 'cbi-button-apply',
	danger: 'cbi-button-negative'
};

function text(value, fallback = '—') {
	return document.createTextNode(value == null || value === '' ? fallback : String(value));
}

function appearance(tone) {
	return {'data-tone': tones.has(tone) ? tone : 'neutral'};
}

function content(children) {
	return Array.isArray(children) ? children.filter(child => child != null) : children == null ? [] : [children];
}

function styles() {
	if (!document.getElementById('luci-cellular-ui-styles')) {
		document.head.appendChild(E('link', {
			id: 'luci-cellular-ui-styles', rel: 'stylesheet', href: L.resource('cellular/ui-kit.css')
		}));
	}
}

function panel(children) {
	styles();
	return E('div', {class: 'cellular-ui'}, content(children));
}

function grid(children) {
	return E('div', {class: 'cellular-ui-grid'}, content(children));
}

function field(label, control) {
	const toggle = control.type === 'checkbox';
	return E('label', {class: 'cellular-ui-field' + (toggle ? ' cellular-ui-field-toggle' : '')},
		[E('span', {}, text(label)), control]);
}

function card(title, children, hint) {
	return E('section', {class: 'cellular-ui-card'}, [
		title ? E('h3', {}, text(title)) : null,
		hint ? E('p', {class: 'cellular-ui-muted'}, text(hint)) : null,
		E('div', {class: 'cellular-ui-card-body'}, content(children))
	].filter(Boolean));
}

function metric(label, value, {detail, tone} = {}) {
	return E('div', Object.assign({class: 'cellular-ui-metric'}, appearance(tone)), [
		E('span', {class: 'cellular-ui-muted'}, text(label)),
		E('strong', {}, text(value)),
		detail == null || detail === '' ? null : E('small', {class: 'cellular-ui-muted'}, text(detail))
	].filter(Boolean));
}

function badge(label, tone) {
	return E('span', Object.assign({class: 'cellular-ui-badge'}, appearance(tone)), text(label));
}

// The adapter provides the sampling time and can report staleness independently of wall-clock age.
function freshness({stale, timestamp} = {}, {
	now = Date.now() / 1000, maxAge = null, freshLabel = _('Updated'),
	staleLabel = _('Data may be out of date'), unknownLabel = _('Waiting for data')
} = {}) {
	const sampled = Number(timestamp);
	const date = new Date(sampled * 1000);
	if (sampled <= 0 || !Number.isFinite(date.valueOf()))
		return badge(unknownLabel, 'neutral');

	const expired = stale || (maxAge != null && now - sampled >= maxAge);
	return E('span', {class: 'cellular-ui-freshness'}, [
		badge(expired ? staleLabel : freshLabel, expired ? 'warning' : 'success'),
		E('time', {datetime: date.toISOString(), class: 'cellular-ui-muted'}, text(date.toLocaleString()))
	]);
}

// Supply ordered thresholds for a measurement where higher is better.
function quality(value, {good, fair, poor}) {
	if (value == null || value === '' || !Number.isFinite(Number(value)))
		return 'neutral';
	if (value >= good)
		return 'success';
	if (value >= fair)
		return 'info';
	return value >= poor ? 'warning' : 'danger';
}

function notice(message, severity = 'info') {
	const kind = ['error', 'warning', 'info', 'success'].includes(severity) ? severity : 'info';
	const banner = ui.addNotification(null, E('p', {}, text(message)), kind);
	banner.setAttribute('role', kind === 'error' ? 'alert' : 'status');
}

function confirm({title = _('Confirm'), message, acceptLabel = _('Confirm'), cancelLabel = _('Cancel'), kind = 'danger'}) {
	const origin = document.activeElement;
	return new Promise(resolve => {
		function close(accepted) {
			ui.hideModal();
			dialog.onkeydown = null;
			if (origin instanceof HTMLElement && origin.isConnected)
				origin.focus();
			resolve(accepted);
		}

		const cancel = E('button', {
			type: 'button', class: 'btn cbi-button-neutral', click: () => close(false)
		}, text(cancelLabel));
		const accept = E('button', {
			type: 'button', class: 'btn ' + (buttonStyles[kind] || buttonStyles.danger), click: () => close(true)
		}, text(acceptLabel));
		const dialog = ui.showModal(text(title), [
			E('p', {}, text(message)),
			E('div', {class: 'right'}, [cancel, ' ', accept])
		]);
		dialog.setAttribute('role', 'dialog');
		dialog.setAttribute('aria-modal', 'true');
		dialog.setAttribute('aria-label', title);
		dialog.onkeydown = (event) => {
			if (event.key === 'Escape') {
				event.preventDefault();
				event.stopPropagation();
				close(false);
				return;
			}
			if (event.key !== 'Tab')
				return;
			if (event.shiftKey && document.activeElement === cancel) {
				event.preventDefault();
				accept.focus();
			} else if (!event.shiftKey && document.activeElement === accept) {
				event.preventDefault();
				cancel.focus();
			}
		};
		cancel.focus();
	});
}

function action(label, onClick, {disabled, busyLabel = _('Working…'), confirm: confirmation, kind = 'normal'} = {}) {
	const isDisabled = () => typeof disabled === 'function' ? !!disabled() : !!disabled;
	const style = buttonStyles[kind] || buttonStyles.normal;
	const button = E('button', {type: 'button', class: 'btn ' + style}, text(label));
	button.disabled = isDisabled();
	let busy = false;

	async function run() {
		if (busy || button.disabled || isDisabled())
			return;

		const hadFocus = document.activeElement === button;
		busy = true;
		button.disabled = true;
		button.setAttribute('aria-busy', 'true');
		button.textContent = busyLabel;
		try {
			if (!confirmation || await confirm({title: label, kind, ...confirmation}))
				await onClick();
		} catch (error) {
			notice(error?.message || error, 'error');
		} finally {
			button.textContent = label;
			button.removeAttribute('aria-busy');
			button.disabled = isDisabled();
			busy = false;
			const focused = document.activeElement;
			if (hadFocus && !button.disabled && (focused === document.body || focused?.closest('#modal_overlay')))
				button.focus();
		}
	}

	button.addEventListener('click', run);

	return button;
}

return baseclass.extend({styles, panel, grid, field, card, metric, badge, freshness, quality, notice, confirm, action});
