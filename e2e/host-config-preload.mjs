const HOST_CONFIG_KEY = Symbol.for("pi-pika.host-config");
const raw = process.env.PIKA_E2E_HOST_CONFIG;
if (typeof raw === "string" && raw.trim().length > 0) {
	globalThis[HOST_CONFIG_KEY] = JSON.parse(raw);
}
