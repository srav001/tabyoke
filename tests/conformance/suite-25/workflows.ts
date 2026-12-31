import type { JsonRecord } from '../../../src/core/format.ts';

const families = {
	freight: {
		singular: 'shipment',
		plural: 'shipments',
		subject: 'units',
		assignment: 'depot',
		choices: ['North', 'Riverside', 'West'],
		verb: 'Dispatch',
		source: 'Shipment manifest'
	},
	accounts: {
		singular: 'invoice',
		plural: 'invoices',
		subject: 'amount',
		assignment: 'review team',
		choices: ['Operations', 'Finance', 'West Desk'],
		verb: 'Reconciliation',
		source: 'Accounts register'
	},
	intake: {
		singular: 'application',
		plural: 'applications',
		subject: 'approved places',
		assignment: 'review desk',
		choices: ['Front Desk', 'Central Desk', 'Support Desk'],
		verb: 'Intake',
		source: 'Intake register'
	},
	inventory: {
		singular: 'stock line',
		plural: 'stock lines',
		subject: 'stock quantity',
		assignment: 'stockroom',
		choices: ['Ground Floor', 'Annex', 'Cold Store'],
		verb: 'Inventory',
		source: 'Stock register'
	},
	repair: {
		singular: 'work order',
		plural: 'work orders',
		subject: 'approved hours',
		assignment: 'crew',
		choices: ['Day Crew', 'Response Crew', 'Night Crew'],
		verb: 'Maintenance',
		source: 'Maintenance register'
	}
};
const definitions: readonly [string, number, number, keyof typeof families, string, string?][] = [
	['morning-inbound', 0, 2, 'freight', 'Morning inbound'],
	['branch-stock', 7, 2, 'inventory', 'Branch stock', 'sort'],
	['warehouse-close', 9, 4, 'freight', 'Warehouse intake', 'sort'],
	['supplier-recon', 10, 4, 'accounts', 'Supplier reconciliation', 'tab'],
	['intake-audit', 11, 4, 'intake', 'Intake audit', 'upload note'],
	['cold-store', 12, 4, 'inventory', 'Cold store audit', 'sort note'],
	['maintenance-week', 13, 4, 'repair', 'Weekly maintenance', 'note'],
	['day-receiving', 14, 4, 'freight', 'Afternoon receiving', 'tab'],
	['backlog-review', 15, 4, 'intake', 'Backlog review', 'note'],
	['monthly-stock', 16, 4, 'inventory', 'Monthly stock count', 'upload'],
	['full-inbound-day', 17, 8, 'freight', 'End-of-day inbound', 'sort'],
	['two-desk-close', 18, 8, 'accounts', 'Two-desk close', 'tab'],
	['grant-intake', 19, 6, 'intake', 'Grant intake', 'upload note audit'],
	['all-stockrooms', 20, 7, 'inventory', 'All stockrooms', 'sort note'],
	['end-of-week-repairs', 21, 7, 'repair', 'End-of-week repairs', 'note'],
	['cross-dock-day', 22, 8, 'freight', 'Cross-dock day', 'tab'],
	['invoice-cleanup', 23, 8, 'accounts', 'Invoice cleanup', 'upload']
];
const workflows = [];
for (const [id, index, count, family, title, flags = ''] of definitions) {
	const words = families[family];
	const options = new Set(flags.split(' '));
	let total = 0;
	const rows = Array.from({ length: count }, (_, i) => {
		const expected = 12 + (((index + 2) * 17 + i * 13) % 58);
		total += expected;
		return {
			code: `D${index + 11}-${String(i + 1).padStart(2, '0')}`,
			expected,
			recorded: expected + (i % 2 === 0 ? 3 : -4),
			// SAFETY: The index is taken modulo the choice count.
			depot: words.choices[(index + i) % words.choices.length] as string
		};
	});
	const workflow = {
		id,
		title,
		words,
		rows,
		total,
		seal: `CL-${9137 + index * 37}`,
		sort: options.has('sort'),
		tab: options.has('tab'),
		upload: options.has('upload'),
		note: options.has('note'),
		audit: options.has('audit')
	};
	workflows.push([id, workflow] as const);
}
export const workflowById = new Map(workflows);
export type Workflow = NonNullable<ReturnType<(typeof workflowById)['get']>>;
function written(name: string, data: JsonRecord = {}): [string, JsonRecord] {
	return [name, data];
}

export function expectedEvents(w: Workflow) {
	const result = [
		...(w.tab ? [written('source-open')] : []),
		written('manifest'),
		...(w.sort ? [written('sort')] : []),
		...(w.upload
			? [written('attachment', { name: 'vendor-note.txt', text: 'Vendor note: approved test fixture.\n' })]
			: [])
	];
	for (const [i, row] of w.rows.entries()) {
		if (i > 0 && i % 2 === 0) {
			result.push(written('page', { page: i / 2 + 1 }));
		}
		result.push(
			written('record-open', { code: row.code }),
			...(w.audit && i === 0 ? [written('validation-error', { code: row.code, field: 'note' })] : []),
			written('review', {
				code: row.code,
				quantity: row.expected,
				depot: row.depot,
				...(w.note && { note: 'Matched to register' })
			}),
			written('commit', { code: row.code }),
			written('queue-return', { code: row.code })
		);
	}
	result.push(written('report', { count: w.rows.length, total: w.total, seal: w.seal }));
	return result;
}
