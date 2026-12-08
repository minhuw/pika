import net from "node:net";

function connect(host: string, port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = net.connect({ host, port });
		const done = (open: boolean) => { socket.destroy(); resolve(open); };
		socket.setTimeout(1000, () => done(false));
		socket.once("connect", () => done(true));
		socket.once("error", () => done(false));
	});
}

export const tcpOpen = async (port: number): Promise<boolean> => (await connect("127.0.0.1", port)) || (await connect("::1", port));

export async function httpUp(url: string): Promise<boolean> {
	try {
		const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(2000) });
		await response.body?.cancel();
		return response.status < 500;
	} catch {
		return false;
	}
}

export function pollUntil(probe: () => Promise<boolean>, intervalMs: number, onOpen: () => void): () => void {
	let stopped = false;
	let timer: NodeJS.Timeout | undefined;
	const tick = async () => {
		if (!(await probe()) || stopped) {
			if (!stopped) timer = setTimeout(tick, intervalMs);
			return;
		}
		stopped = true;
		onOpen();
	};
	void tick();
	return () => { stopped = true; clearTimeout(timer); };
}
