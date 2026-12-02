use pika_rtc_helper::limits::DEFAULT_ZERO_SESSION_EXIT_MS;
use pika_rtc_helper::runtime::{RuntimeConfig, run_stdio_loop};
use tokio::io::{BufReader, stdin, stdout};

fn parse_idle_exit_ms() -> u64 {
	let mut args = std::env::args().skip(1);
	while let Some(arg) = args.next() {
		if arg == "--idle-exit-ms" {
			if let Some(val) = args.next()
				&& let Ok(ms) = val.parse::<u64>()
			{
				return ms;
			}
		} else if let Some(val) = arg.strip_prefix("--idle-exit-ms=")
			&& let Ok(ms) = val.parse::<u64>()
		{
			return ms;
		}
	}
	DEFAULT_ZERO_SESSION_EXIT_MS
}

#[tokio::main]
async fn main() {
	tracing_subscriber::fmt()
		.with_writer(std::io::stderr)
		.with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
		.init();

	let config = RuntimeConfig::new(parse_idle_exit_ms());
	let reader = BufReader::new(stdin());
	let writer = stdout();

	if let Err(err) = run_stdio_loop(reader, writer, config).await {
		eprintln!("pika-rtc-helper: fatal I/O error: {}", err);
		std::process::exit(1);
	}
}
