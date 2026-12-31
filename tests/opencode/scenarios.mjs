const seen = (events, event) => events.filter((entry) => entry.event === event);
const visited = (events, path) => seen(events, 'visit').some((entry) => entry.data.path === path);

const BOOKING = {
	name: 'Ada Vance',
	depot: 'Riverside',
	date: '2027-01-14',
	time: '09:30',
	receipt: 'on',
	service: 'priority'
};

export const scenarios = {
	read: {
		prompt: (origin) =>
			`Open ${origin}/nav, follow "Depot list" and then "North depot", and tell me the reference shown on that page.`,
		checks: ({ events, answer }) => ({
			'North depot page visited': visited(events, '/nav/north'),
			'answer has Juniper 62': answer.includes('Juniper 62')
		})
	},
	form: {
		prompt: (origin) =>
			`Open ${origin}/whole-form and book a pickup: name Ada Vance, depot Riverside, pickup date 14 January 2027, ` +
			'pickup time 09:30, email receipt on, priority service. Save it, then tell me what the page says.',
		checks: ({ events }) => {
			const sent = seen(events, 'whole-form');
			return {
				'one booking submitted': sent.length === 1,
				'submitted values match': Object.entries(BOOKING).every(([key, value]) => sent[0]?.data[key] === value)
			};
		}
	},
	script: {
		prompt: (origin) =>
			'Do all of this in one browser_script call. For each of these pages, open it and press its only button, ' +
			`then collect the text that appears: ${origin}/click, ${origin}/spa, ${origin}/shadow. Report the three texts.`,
		checks: ({ events, answer, toolCalls }) => ({
			'all three buttons pressed': ['click', 'spa', 'shadow'].every((event) => seen(events, event).length > 0),
			'answer has all three texts': ['Quartz 36', 'Silver 26', 'Topaz 57'].every((text) => answer.includes(text)),
			'browser_script used': (toolCalls.browser_script ?? 0) > 0
		})
	}
};
