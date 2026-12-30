/*
 * Runs inside a web document's page, before the page's own code, and answers the app's questions about layout.
 * The page can see and break this script, so the app treats every answer as a hint: an answer is only numbers and
 * element ids, and the app reads all text and all places from its own copy of the source.
 */
(() => {
	const ATTRIBUTE = "data-pika-id";
	const parentWindow = window.parent;
	const send = parentWindow.postMessage.bind(parentWindow);
	const post = (type, body) => send({ pika: "doc-page", type, ...body }, "*");
	const queryAll = Document.prototype.querySelector;
	const byId = (id) => queryAll.call(document, `[${ATTRIBUTE}="${Number(id)}"]`);
	const box = (rect) => ({ x: rect.left, y: rect.top, width: rect.width, height: rect.height });
	// Only this script has a nonce, and only where the page's own scripts are off.
	const still = Boolean(document.currentScript?.nonce);
	document.currentScript?.remove();

	// No policy directive stops WebRTC in Chromium, so its entry points go away. A nested srcdoc frame would bring
	// them back in a fresh window, so nested srcdoc frames are off: the page's policy (`PAGE_POLICY`) sends every
	// string that becomes HTML through this one Trusted Types policy, and `annotate` removed them from the source.
	for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection", "WebTransport", "XSLTProcessor"]) delete window[name];
	if (!still && !window.trustedTypes) throw new Error("This browser cannot confine the page");
	// Taken now, and no regular expression: the page can change every prototype later.
	const bound = Function.prototype.call.bind.bind(Function.prototype.call);
	const lower = bound(String.prototype.toLowerCase);
	const indexOf = bound(String.prototype.indexOf);
	const sliceOf = bound(String.prototype.slice);
	const codeAt = bound(String.prototype.charCodeAt);
	const fromCode = String.fromCharCode;
	const has = (text, word) => indexOf(lower(text), word) >= 0;
	const disarm = (html) => {
		if (!has(html, "srcdoc")) return html;
		let out = "";
		let from = 0;
		for (let i = 0; i + 6 <= html.length; i++) {
			let word = "";
			for (let j = 0; j < 6; j++) word += fromCode(codeAt(html, i + j) | 32);
			if (word !== "srcdoc") continue;
			out += `${sliceOf(html, from, i)}data-off`;
			from = i + 6;
		}
		return out + sliceOf(html, from);
	};
	let written = "";
	window.trustedTypes?.createPolicy("default", {
		createHTML(html, _type, sink) {
			if (has(sink, "srcdoc")) return "";
			const safe = disarm(html);
			if (indexOf(sink, "write") < 0) return safe;
			// document.write may split the word over several calls.
			if (has(written + safe, "srcdoc")) return "";
			written = sliceOf(written + safe, -5);
			return safe;
		},
		createScript: (code) => code,
		createScriptURL: (url) => url,
	});

	const owner = (node) => {
		const element = node && node.nodeType === 1 ? node : node?.parentElement;
		return element?.closest(`[${ATTRIBUTE}]`) ?? null;
	};
	const caret = (x, y) => {
		let node;
		let offset;
		if (document.caretPositionFromPoint) {
			const position = document.caretPositionFromPoint(x, y);
			node = position?.offsetNode;
			offset = position?.offset;
		} else {
			const range = document.caretRangeFromPoint?.(x, y);
			node = range?.startContainer;
			offset = range?.startOffset;
		}
		if (node?.nodeType !== 3) return null;
		const element = node.parentElement;
		if (!element?.hasAttribute(ATTRIBUTE)) return null;
		const texts = [...element.childNodes].filter((child) => child.nodeType === 3);
		return { id: Number(element.getAttribute(ATTRIBUTE)), text: texts.indexOf(node), offset };
	};

	const answers = {
		hit({ x, y }) {
			const element = owner(document.elementFromPoint(x, y));
			if (!element) return { id: null };
			return { id: Number(element.getAttribute(ATTRIBUTE)), rect: box(element.getBoundingClientRect()), caret: caret(x, y) };
		},
		rects({ ids }) {
			return {
				rects: ids.map((id) => {
					const rect = byId(id)?.getBoundingClientRect();
					return rect && (rect.width > 0 || rect.height > 0) ? box(rect) : null;
				}),
			};
		},
		/** The live texts of an element, and null for a <br>, to find out whether a script changed it. */
		text({ id }) {
			const nodes = [...(byId(id)?.childNodes ?? [])];
			return {
				parts: nodes.every((node) => node.nodeType === 3 || node.localName === "br")
					? nodes.map((node) => (node.nodeType === 3 ? node.data : null))
					: null,
			};
		},
		reveal({ id }) {
			const element = byId(id);
			element?.scrollIntoView({ block: "center", behavior: "instant" });
			return { found: Boolean(element) };
		},
		scroll({ x, y }) {
			window.scrollTo(x, y);
			return {};
		},
		wheel({ x, y, dx, dy }) {
			let element = document.elementFromPoint(x, y);
			while (element && element !== document.documentElement) {
				const { overflowY, overflowX } = getComputedStyle(element);
				const vertical = dy !== 0 && element.scrollHeight > element.clientHeight && /auto|scroll/.test(overflowY);
				const horizontal = dx !== 0 && element.scrollWidth > element.clientWidth && /auto|scroll/.test(overflowX);
				if (vertical || horizontal) {
					const [top, left] = [element.scrollTop, element.scrollLeft];
					element.scrollBy(dx, dy);
					if (element.scrollTop !== top || element.scrollLeft !== left) return {};
				}
				element = element.parentElement;
			}
			window.scrollBy(dx, dy);
			return {};
		},
		ping: () => ({}),
	};

	addEventListener("message", (event) => {
		const message = event.data;
		if (event.source !== parentWindow || message?.pika !== "doc-frame" || !Object.hasOwn(answers, message.type)) return;
		event.stopImmediatePropagation();
		post("answer", { request: message.request, answer: answers[message.type](message) });
	});

	const linkOf = (node) => node.getAttribute("href") ?? node.getAttributeNS("http://www.w3.org/1999/xlink", "href");
	let pending = false;
	const layout = () => {
		if (pending) return;
		pending = true;
		requestAnimationFrame(() => {
			pending = false;
			post("layout", { x: scrollX, y: scrollY });
		});
	};
	addEventListener("scroll", layout, { capture: true, passive: true });
	addEventListener("resize", layout);

	const jump = (fragment) => {
		let name = fragment;
		try {
			name = decodeURIComponent(fragment);
		} catch {
			// Not percent-encoded; the raw name is the name.
		}
		const target = document.getElementById(name) ?? document.getElementsByName(name)[0];
		if (target) target.scrollIntoView();
		else if (name === "" || name.toLowerCase() === "top") window.scrollTo(0, 0);
	};
	// The policy blocks every address, and a blocked navigation would replace the page with an error page.
	addEventListener(
		"click",
		(event) => {
			const link = event
				.composedPath()
				.find((node) => node.nodeType === 1 && ["a", "area"].includes(node.localName) && linkOf(node) !== null);
			if (!link) return;
			const href = linkOf(link).trim();
			if (href.toLowerCase().startsWith("javascript:")) return;
			if (!href.startsWith("#")) {
				event.preventDefault();
				post("link", {});
				return;
			}
			// A place in this page: the browser would look for it in the address of the outer frame, and leave. The page's
			// own handlers come first and may cancel the click, so this waits for the end of the event.
			const finish = (last) => {
				if (last !== event || event.defaultPrevented) return;
				event.preventDefault();
				jump(href.slice(1));
			};
			addEventListener("click", finish, { once: true });
			// A handler that stops the event keeps it from getting there.
			for (const name of ["stopPropagation", "stopImmediatePropagation"]) {
				event[name] = () => {
					Event.prototype[name].call(event);
					removeEventListener("click", finish);
					if (event.defaultPrevented) return;
					event.preventDefault();
					let canceled = false;
					event.preventDefault = () => {
						canceled = true;
					};
					setTimeout(() => canceled || jump(href.slice(1)));
				};
			}
		},
		true,
	);

	addEventListener("error", (event) => {
		if (event.message) post("error", { message: String(event.message).slice(0, 500), line: event.lineno });
	});
	addEventListener("unhandledrejection", (event) => {
		post("error", { message: `Uncaught (in promise) ${String(event.reason)}`.slice(0, 500), line: 0 });
	});
	addEventListener("securitypolicyviolation", (event) => {
		post("blocked", { directive: String(event.effectiveDirective).slice(0, 60), address: String(event.blockedURI).slice(0, 200) });
	});
	addEventListener("DOMContentLoaded", () => {
		new ResizeObserver(layout).observe(document.documentElement);
		post("ready", {});
	});
})();
