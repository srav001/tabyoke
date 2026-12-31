export function fillEditable(element: HTMLElement, value: string) {
	const doc = element.ownerDocument;
	const isInput = element instanceof HTMLInputElement;
	const input = isInput ? { _tag: 'Input' as const, element, type: element.type } : { _tag: 'Other' as const };
	const control = isInput || element instanceof HTMLTextAreaElement;
	function canEdit() {
		return (
			(input._tag === 'Other' || input.element.type === input.type) &&
			element.isConnected &&
			element.checkVisibility({ visibilityProperty: true }) &&
			!element.closest('[inert], [aria-disabled="true"], [aria-readonly="true"]') &&
			(control ? !element.matches(':disabled, [readonly]') : element.isContentEditable)
		);
	}
	function stillTargeted() {
		let root: Document | ShadowRoot = doc;
		while (root.activeElement?.shadowRoot?.activeElement) {
			root = root.activeElement.shadowRoot;
		}
		return root.activeElement === element && canEdit();
	}
	if (!canEdit()) {
		return 'Gone';
	}
	element.focus();
	if (!stillTargeted()) {
		return 'Gone';
	}
	if (control) {
		element.select();
	} else {
		const range = doc.createRange();
		range.selectNodeContents(element);
		doc.getSelection()?.removeAllRanges();
		doc.getSelection()?.addRange(range);
	}
	if (!stillTargeted()) {
		return 'Gone';
	}
	const before = control ? element.value : '';
	if (!doc.execCommand(value === '' ? 'delete' : 'insertText', false, value)) {
		return 'Unchanged';
	}
	// EDGE_CASE: A controlled input can put the old value back while the edit runs.
	if (control && element.value === before) {
		// SAFETY: A shallow clone is the same kind of control, so it cleans the value the same way.
		const probe = element.cloneNode() as typeof element;
		probe.value = value;
		return probe.value === before ? 'Filled' : 'Unchanged';
	}
	return 'Filled';
}

export function assignTransferredFiles(input: HTMLInputElement, files: readonly File[]) {
	const transfer = new DataTransfer();
	for (const file of files) {
		transfer.items.add(file);
	}
	input.files = transfer.files;
	input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
	input.dispatchEvent(new Event('change', { bubbles: true }));
	return true;
}
