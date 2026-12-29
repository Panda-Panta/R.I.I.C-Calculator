//! Standalone JSON CLI. The optional line protocol only repeats the same
//! complete simulation for paired benchmarks, without retaining world state.
use anyhow::{Context, Result, bail, ensure};
use riic_simulator::simulate;
use serde_json::{Value, json};
use std::{
    env,
    fs::{self, File},
    io::{self, BufRead, BufWriter, Read, Write},
    path::PathBuf,
    time::Instant,
};

const HELP: &str = "riic-simulator --input <request.json> [--output <report.json> | --bench [--server]]\n\
Read a Mower plan, a workspace request or a simulation worker request.\n\
Without --output the report is written to stdout. --bench outputs only counters and engine time.\n\
With --bench --server each line containing run requests one independent simulation; EOF exits.";

#[derive(Default)]
struct Args {
    input: PathBuf,
    output: Option<PathBuf>,
    bench: bool,
    server: bool,
}
impl Args {
    fn parse() -> Result<Option<Self>> {
        let mut opts = Self::default();
        let mut args = env::args_os().skip(1);
        while let Some(arg) = args.next() {
            match arg.to_str() {
                Some("--input") => opts.input = args.next().context("Missing --input path")?.into(),
                Some("--output") => {
                    opts.output = Some(args.next().context("Missing --output path")?.into())
                }
                Some("--bench") => opts.bench = true,
                Some("--server") => opts.server = true,
                Some("--help" | "-h") => {
                    println!("{HELP}");
                    return Ok(None);
                }
                _ => bail!("Unknown argument: {}\n{HELP}", arg.to_string_lossy()),
            }
        }
        ensure!(!opts.input.as_os_str().is_empty(), "{HELP}");
        ensure!(!opts.server || opts.bench, "--server requires --bench");
        ensure!(
            !opts.bench || opts.output.is_none(),
            "--bench does not write reports"
        );
        if let Some(path) = &opts.output
            && path.exists()
        {
            ensure!(
                path.canonicalize()? != opts.input.canonicalize()?,
                "Input and output must be separate files"
            );
        }
        Ok(Some(opts))
    }
}

fn run(args: &Args, out: &mut impl Write) -> Result<()> {
    let bytes =
        fs::read(&args.input).with_context(|| format!("Cannot read {}", args.input.display()))?;
    let request: Value =
        serde_json::from_slice(bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes))?;
    let start = Instant::now();
    let report = simulate(&request)?;
    // A benchmark must finish constructing all report fields, including the timeline.
    std::hint::black_box(&report);
    let engine_ms = start.elapsed().as_secs_f64() * 1000.;
    if args.bench {
        let r = &report.fields;
        let count = |v: &Value| v.as_array().map_or(0, Vec::len);
        let stats = json!({
           "engineMs":engine_ms, "success":r["success"],"elapsedHours":r["elapsedHours"],
           "observedHours":r["observedHours"],"events":count(&r["events"]),
           "segments":report.segments.len(),"operators":count(&r["operators"]),
           "rooms":count(&r["rooms"]), "productionEvents":report.production.as_ref().map_or(0,|p|p.event_count())
        });
        serde_json::to_writer(&mut *out, &stats)?;
        writeln!(out)?;
    } else if let Some(path) = &args.output {
        let mut file = BufWriter::with_capacity(256 * 1024, File::create(path)?);
        serde_json::to_writer(&mut file, &report)?;
        file.flush()?;
    } else {
        serde_json::to_writer(&mut *out, &report)?;
        writeln!(out)?;
    }
    out.flush()?;
    Ok(())
}

// The desktop process owns both pipes. A request can supply data only, never
// CLI switches or filenames. Keep binary rows separate from status messages.
fn desktop() -> Result<()> {
    ensure!(
        env::args_os().len() == 2,
        "--desktop does not accept file arguments"
    );
    let mut bytes = Vec::new();
    const LIMIT: u64 = 64 * 1024 * 1024;
    io::stdin().lock().take(LIMIT + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() as u64 <= LIMIT, "桌面仿真请求超过 64 MiB");
    let input: Value = serde_json::from_slice(&bytes)?;
    ensure!(
        input["workspace"].is_object() && input["options"]["engine"] == "simulation",
        "桌面仿真请求缺少工作区或仿真选项"
    );
    let mut last: Option<(Instant, &str)> = None;
    let mut latest = None;
    let report = riic_simulator::simulate_with_progress(&input, &mut |mut p| {
        if last.is_none_or(|(at, phase)| {
            p.activity.is_some()
                || phase != p.phase
                || at.elapsed().as_millis() >= 100
                || p.elapsed_hours >= p.total_hours
        }) {
            // The WebView polls the latest heartbeat. A faster progress update
            // must not overwrite a slow-task observation before it is read.
            if p.activity.is_none() {
                p.activity = latest.take();
            }
            if let Ok(message) = serde_json::to_string(&p) {
                eprintln!("RIIC_PROGRESS {message}");
            }
            latest = p.activity;
            last = Some((Instant::now(), p.phase));
        }
    })?;
    let mut out = BufWriter::with_capacity(256 * 1024, io::stdout().lock());
    report.write_desktop(&mut out)?;
    out.flush()?;
    Ok(())
}

fn main() -> Result<()> {
    if env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--desktop")) {
        return desktop();
    }
    let Some(args) = Args::parse()? else {
        return Ok(());
    };
    let mut out = BufWriter::new(io::stdout().lock());
    if args.server {
        for line in io::stdin().lock().lines() {
            ensure!(line?.trim() == "run", "Expected run");
            run(&args, &mut out)?;
        }
    } else {
        run(&args, &mut out)?;
    }
    Ok(())
}
