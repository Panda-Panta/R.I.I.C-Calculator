//! Standalone JSON CLI. The optional line protocol only repeats the same
//! complete simulation for paired benchmarks, without retaining world state.
use anyhow::{Context, Result, bail, ensure};
use riic_simulator::simulate;
use serde_json::{Value, json};
use std::{
    env,
    fs::{self, File},
    io::{self, BufRead, BufWriter, Write},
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

fn main() -> Result<()> {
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
