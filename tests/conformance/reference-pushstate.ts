export const referencePushstate = {
	turns: [
		{
			tool: 'act',
			input: {
				steps: [
					{
						action: 'navigate',
						url: 'http://127.0.0.1:4311/delay/pushstate-0'
					}
				],
				screenshot: 'none'
			},
			reply: 'Browser-use action completed.\nPage state: /delay/pushstate-0 | title "PushState Zero-Network SPA · Dispatch Desk" | scrollY 0 of 900, viewport 900, atTop true, atBottom true | headings ["PushState Zero-Network SPA"]\nOutline: main "main"@9%, h1 "PushState Zero-Network SPA"@9%\nText:\nDispatch Desk / test workspace\nPushState Zero-Network SPA\nCatalog Home\nSelect a section to navigate with zero network calls.\nStep #0',
			refs: 'Refs:\nr2e1 button "Product A"\nr2e2 button "Product B"\nr2e3 button "Cart"\nr2e4 button "Checkout"',
			url: 'http://127.0.0.1:4311/delay/pushstate-0',
			epoch: 2
		},
		{
			tool: 'act',
			input: {
				steps: [
					{
						action: 'click',
						ref: 'r2e1'
					}
				],
				screenshot: 'none'
			},
			reply: 'Browser-use action completed.\nPage state: /delay/pushstate-0/product-a | title "PushState Zero-Network SPA · Dispatch Desk" | scrollY 0 of 900, viewport 900, atTop true, atBottom true | headings ["PushState Zero-Network SPA"]\nOutline: main "main"@9%, h1 "PushState Zero-Network SPA"@9%\nFacts: focus button "Product A"\nText:\nDispatch Desk / test workspace\nPushState Zero-Network SPA\nProduct A Details\nPrice: $19.99 · SKU-A1 · In stock\nStep #1',
			refs: 'Refs:\nr3e1 button "Product A"\nr3e2 button "Product B"\nr3e3 button "Cart"\nr3e4 button "Checkout"',
			url: 'http://127.0.0.1:4311/delay/pushstate-0/product-a',
			epoch: 3
		},
		{
			tool: 'act',
			input: {
				steps: [
					{
						action: 'click',
						ref: 'r3e2'
					}
				],
				screenshot: 'none'
			},
			reply: 'Browser-use action completed.\nPage state: /delay/pushstate-0/product-b | title "PushState Zero-Network SPA · Dispatch Desk" | scrollY 0 of 900, viewport 900, atTop true, atBottom true | headings ["PushState Zero-Network SPA"]\nOutline: main "main"@9%, h1 "PushState Zero-Network SPA"@9%\nFacts: focus button "Product B"\nText:\nDispatch Desk / test workspace\nPushState Zero-Network SPA\nProduct B Details\nPrice: $39.99 · SKU-B2 · In stock\nStep #2',
			refs: 'Refs:\nr4e1 button "Product A"\nr4e2 button "Product B"\nr4e3 button "Cart"\nr4e4 button "Checkout"',
			url: 'http://127.0.0.1:4311/delay/pushstate-0/product-b',
			epoch: 4
		},
		{
			tool: 'act',
			input: {
				steps: [
					{
						action: 'click',
						ref: 'r4e3'
					}
				],
				screenshot: 'none'
			},
			reply: 'Browser-use action completed.\nPage state: /delay/pushstate-0/cart | title "PushState Zero-Network SPA · Dispatch Desk" | scrollY 0 of 900, viewport 900, atTop true, atBottom true | headings ["PushState Zero-Network SPA"]\nOutline: main "main"@9%, h1 "PushState Zero-Network SPA"@9%\nFacts: focus button "Cart"\nText:\nDispatch Desk / test workspace\nPushState Zero-Network SPA\nCart Summary\n2 items · Subtotal $59.98\nStep #3',
			refs: 'Refs:\nr5e1 button "Product A"\nr5e2 button "Product B"\nr5e3 button "Cart"\nr5e4 button "Checkout"',
			url: 'http://127.0.0.1:4311/delay/pushstate-0/cart',
			epoch: 5
		},
		{
			tool: 'act',
			input: {
				steps: [
					{
						action: 'click',
						ref: 'r5e4'
					}
				],
				screenshot: 'none'
			},
			reply: 'Browser-use action completed.\nPage state: /delay/pushstate-0/checkout | title "PushState Zero-Network SPA · Dispatch Desk" | scrollY 0 of 900, viewport 900, atTop true, atBottom true | headings ["PushState Zero-Network SPA"]\nOutline: main "main"@9%, h1 "PushState Zero-Network SPA"@9%\nFacts: focus button "Checkout"\nText:\nDispatch Desk / test workspace\nPushState Zero-Network SPA\nCheckout Step\nOrder Total $64.78 · Ready to place\nStep #4',
			refs: 'Refs:\nr6e1 button "Product A"\nr6e2 button "Product B"\nr6e3 button "Cart"\nr6e4 button "Checkout"',
			url: 'http://127.0.0.1:4311/delay/pushstate-0/checkout',
			epoch: 6
		},
		{
			tool: 'act',
			input: {
				steps: [
					{
						action: 'click',
						ref: 'r6e1'
					}
				],
				screenshot: 'none'
			},
			reply: 'Browser-use action completed.\nPage state: /delay/pushstate-0/product-a | title "PushState Zero-Network SPA · Dispatch Desk" | scrollY 0 of 900, viewport 900, atTop true, atBottom true | headings ["PushState Zero-Network SPA"]\nOutline: main "main"@9%, h1 "PushState Zero-Network SPA"@9%\nFacts: focus button "Product A"\nText:\nDispatch Desk / test workspace\nPushState Zero-Network SPA\nProduct A Details\nPrice: $19.99 · SKU-A1 · In stock\nStep #5',
			refs: 'Refs:\nr7e1 button "Product A"\nr7e2 button "Product B"\nr7e3 button "Cart"\nr7e4 button "Checkout"',
			url: 'http://127.0.0.1:4311/delay/pushstate-0/product-a',
			epoch: 7
		}
	],
	finalRead: {
		tool: 'read',
		input: {
			mode: 'text',
			scope: 'main'
		},
		reply: 'PushState Zero-Network SPA\nProduct A Product B Cart Checkout\nProduct A Details\nPrice: $19.99 · SKU-A1 · In stock\nStep #5',
		refs: '',
		url: 'http://127.0.0.1:4311/delay/pushstate-0/product-a',
		epoch: null
	}
};
