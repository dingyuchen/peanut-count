use std::{
    env, fs, process,
    process::Command,
    sync::atomic::{AtomicUsize, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};

/// Runs upstream `bean-check` on `text` and returns its stderr on failure.
pub fn bean_check(text: &str) -> Result<(), String> {
    check_export(text, &mut Command::new("bean-check"))
}

pub fn check_export(text: &str, command: &mut Command) -> Result<(), String> {
    static COUNTER: AtomicUsize = AtomicUsize::new(0);
    let timestamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
    let directory = env::temp_dir().join(format!(
        "peanut-core-beancount-{}-{}-{}",
        process::id(),
        timestamp.as_nanos(),
        COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    fs::create_dir(&directory).unwrap();
    let path = directory.join("ledger.beancount");
    let result = fs::write(&path, text).and_then(|()| command.arg(&path).output());
    fs::remove_dir_all(directory).unwrap();
    let output = result.unwrap_or_else(|error| panic!("run {command:?}: {error}"));
    if output.status.success() {
        Ok(())
    } else {
        Err(format!(
            "{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        ))
    }
}
