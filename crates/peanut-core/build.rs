use std::{env, fs, path::PathBuf};

fn main() {
    println!("cargo:rerun-if-changed=templates");
    let mut paths: Vec<_> = fs::read_dir("templates")
        .expect("read email templates directory")
        .map(|entry| entry.expect("read template path").path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "toml"))
        .collect();
    paths.sort();
    let templates: Vec<serde_json::Value> = paths
        .into_iter()
        .map(|path| {
            let source = fs::read_to_string(&path).expect("read email template");
            toml_edit::de::from_str(&source)
                .unwrap_or_else(|err| panic!("{}: {err}", path.display()))
        })
        .collect();
    let output = PathBuf::from(env::var_os("OUT_DIR").expect("OUT_DIR"));
    fs::write(
        output.join("email_templates.json"),
        serde_json::to_vec(&templates).expect("encode email templates"),
    )
    .expect("write embedded email templates");
}
