//! Generates the machine endpoints' types from `schema/machine-api-v2.json`, the JSON Schema the TS daemon's Zod
//! contract last exported (frozen since the TS daemon was removed; edit it by hand until these types are written in
//! Rust). The result is `$OUT_DIR/v2.rs`, readable for reference.
use std::path::Path;

fn main() {
    let schema = Path::new(env!("CARGO_MANIFEST_DIR")).join("schema/machine-api-v2.json");
    println!("cargo:rerun-if-changed={}", schema.display());
    let text = std::fs::read_to_string(&schema).expect("read machine-api-v2.json");
    let root: schemars::schema::RootSchema = serde_json::from_str(&text).expect("parse machine-api-v2.json");
    let mut types = typify::TypeSpace::new(typify::TypeSpaceSettings::default().with_struct_builder(false));
    types.add_root_schema(root).expect("generate v2 types");
    let file = syn::parse2::<syn::File>(types.to_stream()).expect("generated types parse");
    let out = Path::new(&std::env::var("OUT_DIR").unwrap()).join("v2.rs");
    std::fs::write(out, prettyplease::unparse(&file)).expect("write v2.rs");
}
