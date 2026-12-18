// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

//! What the web and the native renderer both read has one copy, in
//! ImmersiveMapCore: the shaders (crates/map-shaders) and the assets that are
//! not code (crates/map-assets: the overview archive of the globe, the label
//! text atlases with their metrics, the POI sprites with their layout, the tree
//! models and the table of which trees stand where). This
//! writes them into packages/immersive-map, the shaders into `src` at the
//! paths the TypeScript imports them by and the assets into `assets` beside
//! the package's own, and the schema's table into `src/style-file/schema.ts` (its comments into
//! `schema-docs.ts`)
//! with the core's example file and the settings of the day and the night
//! beside it (`src/style-file/testdata`), and the two style files the
//! engines ship as modules of their bytes (`src/style-file/presets`), all
//! where git ignores them, the way `npm run build:wasm` writes src/wasm:
//!   cargo run -p core-sync              (npm run core, or npm run shaders)
//!   cargo run -p core-sync -- --force   (the same, discarding edits made here)
//!   cargo run -p core-sync -- --check   (part of npm run check:core)
//!
//! The core comes at the commit Cargo.toml pins, or from a local checkout
//! where a `[patch]` names one, so a shader or an asset is changed in the
//! core and brought here by running this again.
//!
//! Git does not keep the copies, so an edit made to one here would be lost
//! for good if it were written over. The sync notes what it wrote
//! (`.core-synced` at the repository's root, a hash of each file; the
//! `.shaders-synced` of the shaders-only sync is read in its absence), and
//! replaces or removes only a copy that is still what it wrote. A copy
//! changed here, or a `.wgsl` it never wrote, stops it before it writes
//! anything: the change goes to the core, or `--force` discards it. The
//! package's other asset (the pin's distance field) is the web's own, and the
//! sync leaves it alone.
//!
//! `--check` changes nothing: it fails on a copy that is missing, differs
//! from the core's or has no source there.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

fn walk(dir: &Path, files: &mut Vec<PathBuf>) -> std::io::Result<()> {
    for entry in fs::read_dir(dir)? {
        let path = entry?.path();
        if path.is_dir() {
            walk(&path, files)?;
        } else if path.extension().is_some_and(|extension| extension == "wgsl") {
            files.push(path);
        }
    }
    Ok(())
}

/// A file's path under `root`, with `/` between its parts.
fn relative_path(root: &Path, file: &Path) -> String {
    file.strip_prefix(root).expect("under the root").components().map(|part| part.as_os_str().to_string_lossy()).collect::<Vec<_>>().join("/")
}

/// A file's 64-bit FNV-1a hash, the same on every machine and Rust version.
fn hash(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0xcbf2_9ce4_8422_2325, |hash, byte| (hash ^ u64::from(*byte)).wrapping_mul(0x0100_0000_01b3))
}

/// The hash of each copy the last sync wrote, by its path under
/// packages/immersive-map; none before the first. The shaders-only sync's
/// record named the shaders by their path under `src`.
fn read_synced(file: &Path, legacy: &Path) -> BTreeMap<String, u64> {
    let parse = |text: &str, prefix: &str| -> BTreeMap<String, u64> {
        text.lines().filter_map(|line| line.split_once(' ')).filter_map(|(hash, path)| Some((format!("{prefix}{path}"), u64::from_str_radix(hash, 16).ok()?))).collect()
    };
    if let Ok(text) = fs::read_to_string(file) {
        return parse(&text, "");
    }
    fs::read_to_string(legacy).map(|text| parse(&text, "src/")).unwrap_or_default()
}

/// How many shaders and assets the core has, in words.
fn counted() -> String {
    let assets = map_assets::ASSETS.len();
    format!("{} shaders, {assets} {} and the .imstyle schema", map_shaders::SHADERS.len(), if assets == 1 { "asset" } else { "assets" })
}

/// The style files the engines ship (`map_style_file::presets` + Endure
/// presets from `map_style_file::endure_style_bytes`), each a TypeScript
/// module of the file's bytes in base64, so a map reads one without a request
/// and a bundler leaves out the ones a map does not import.
fn style_file_preset_modules() -> [(&'static str, String); 6] {
    let header = "// Written by crates/core-sync from ImmersiveMapCore's crates/map-style-file. Change\n// the file there, never here.\n";
    let endure_light = map_style_file::endure_style_bytes(map_style_file::EndureStylePreset::Light);
    let endure_dark = map_style_file::endure_style_bytes(map_style_file::EndureStylePreset::Dark);
    let endure_ancient_light = map_style_file::endure_style_bytes(map_style_file::EndureStylePreset::AncientLight);
    let endure_ancient_dark = map_style_file::endure_style_bytes(map_style_file::EndureStylePreset::AncientDark);
    [
        (
            "src/style-file/presets/day-bytes.ts",
            format!("{header}\n/** The day, `presets/day.imstyle`, in base64. */\nexport const dayStyleFileBase64 = \"{}\";\n", base64(map_style_file::presets::DAY_FILE)),
        ),
        (
            "src/style-file/presets/night-bytes.ts",
            format!("{header}\n/** The night, `presets/night.imstyle`, in base64. */\nexport const nightStyleFileBase64 = \"{}\";\n", base64(map_style_file::presets::NIGHT_FILE)),
        ),
        (
            "src/style-file/presets/endure-light-bytes.ts",
            format!("{header}\n/** Endure Light preset `.imstyle`, in base64. */\nexport const endureLightStyleFileBase64 = \"{}\";\n", base64(&endure_light)),
        ),
        (
            "src/style-file/presets/endure-dark-bytes.ts",
            format!("{header}\n/** Endure Dark preset `.imstyle`, in base64. */\nexport const endureDarkStyleFileBase64 = \"{}\";\n", base64(&endure_dark)),
        ),
        (
            "src/style-file/presets/endure-ancient-light-bytes.ts",
            format!("{header}\n/** Endure Ancient Light preset `.imstyle`, in base64. */\nexport const endureAncientLightStyleFileBase64 = \"{}\";\n", base64(&endure_ancient_light)),
        ),
        (
            "src/style-file/presets/endure-ancient-dark-bytes.ts",
            format!("{header}\n/** Endure Ancient Dark preset `.imstyle`, in base64. */\nexport const endureAncientDarkStyleFileBase64 = \"{}\";\n", base64(&endure_ancient_dark)),
        ),
    ]
}

/// The bytes in base64, with padding.
fn base64(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(ALPHABET[((n >> (18 - 6 * i)) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// The .imstyle schema's table, and its comments, as the TypeScript modules
/// the package imports: two, so that a map that does not show the comments
/// does not carry them.
fn style_file_schema_modules() -> [(&'static str, String); 2] {
    let header = "// Written by crates/core-sync from ImmersiveMapCore's crates/map-style-file, the .imstyle\n// schema. Change the schema there, never here.\n";
    [
        (
            "src/style-file/schema.ts",
            format!("{header}import type {{ StyleFileSchema }} from \"./schema-types.ts\";\n\nexport const styleFileSchema: StyleFileSchema = {};\n", map_style_file::schema_json()),
        ),
        (
            "src/style-file/schema-docs.ts",
            format!("{header}import type {{ StyleFileSchemaDocs }} from \"./schema-types.ts\";\n\n/** The comments of the .imstyle schema, the engine's documentation of every setting: for an editor. */\nexport const styleFileSchemaDocs: StyleFileSchemaDocs = {};\n", map_style_file::schema_docs_json()),
        ),
    ]
}

#[derive(PartialEq)]
enum Mode {
    Write,
    Force,
    Check,
}

fn main() -> ExitCode {
    let mode = match std::env::args().nth(1).as_deref() {
        None => Mode::Write,
        Some("--force") => Mode::Force,
        Some("--check") => Mode::Check,
        Some(other) => {
            eprintln!("unknown argument {other}: give --check, --force, or nothing to write the shaders and the assets");
            return ExitCode::FAILURE;
        }
    };
    let repository = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let package = repository.join("packages/immersive-map");
    let synced_file = repository.join(".core-synced");
    let synced = read_synced(&synced_file, &repository.join(".shaders-synced"));

    // Every file the core has for the package, by its path under packages/immersive-map.
    let mut core: BTreeMap<String, &'static [u8]> = BTreeMap::new();
    for shader in map_shaders::SHADERS {
        core.insert(format!("src/{}", shader.path), shader.source.as_bytes());
    }
    for asset in map_assets::ASSETS {
        core.insert(format!("assets/{}", asset.name), asset.bytes);
    }
    for (path, module) in style_file_schema_modules() {
        core.insert(path.into(), Box::leak(module.into_boxed_str()).as_bytes());
    }
    core.insert("src/style-file/testdata/example.imstyle".into(), map_style_file::example::FILE);
    core.insert("src/style-file/testdata/example.json".into(), map_style_file::example::SETTINGS.as_bytes());
    // The settings of the two files the engines ship, as the tests read them.
    core.insert("src/style-file/testdata/day.json".into(), map_style_file::presets::DAY_SETTINGS.as_bytes());
    core.insert("src/style-file/testdata/night.json".into(), map_style_file::presets::NIGHT_SETTINGS.as_bytes());
    // The two files the engines ship, each a style file the package carries in its code.
    for (path, module) in style_file_preset_modules() {
        core.insert(path.into(), Box::leak(module.into_boxed_str()).as_bytes());
    }
    // What is here and the core no longer has: every `.wgsl` under src, and
    // the assets the last sync wrote (the package's own assets are not the core's).
    let mut present = Vec::new();
    if let Err(error) = walk(&package.join("src"), &mut present) {
        eprintln!("{}: {error}", package.join("src").display());
        return ExitCode::FAILURE;
    }
    let mut extra: Vec<String> = present.iter().map(|file| relative_path(&package, file)).filter(|path| !core.contains_key(path)).collect();
    extra.extend(synced.keys().filter(|path| (path.starts_with("assets/") || path.starts_with("src/style-file/")) && !core.contains_key(*path) && package.join(path).is_file()).cloned());
    let changed: Vec<&String> = core.iter().filter(|(path, bytes)| fs::read(package.join(path)).ok().as_deref() != Some(**bytes)).map(|(path, _)| path).collect();

    if mode == Mode::Check {
        if changed.is_empty() && extra.is_empty() {
            println!("the {} match ImmersiveMapCore's", counted());
            return ExitCode::SUCCESS;
        }
        for path in &changed {
            eprintln!("differs or is missing: {path}");
        }
        for path in &extra {
            eprintln!("not a file of the core: {path}");
        }
        eprintln!("The shaders, these assets and the .imstyle schema come from ImmersiveMapCore (crates/map-shaders, crates/map-assets, crates/map-style-file). Change one there, with a [patch] in Cargo.toml naming your checkout, then run `npm run core`.");
        return ExitCode::FAILURE;
    }

    // A copy that is not what the last sync wrote was changed here: it is
    // neither replaced nor removed unless asked, and then nothing is written.
    let edited_here = |path: &str| fs::read(package.join(path)).is_ok_and(|bytes| synced.get(path) != Some(&hash(&bytes)));
    let mut kept: Vec<String> = changed.iter().filter(|path| edited_here(path)).map(|path| (*path).clone()).collect();
    kept.extend(extra.iter().filter(|path| edited_here(path)).cloned());
    if mode == Mode::Write && !kept.is_empty() {
        for path in &kept {
            eprintln!("changed here, not in the core: {path}");
        }
        eprintln!("Nothing was written: these copies are not what the last sync wrote, and git does not keep them. Make the change in ImmersiveMapCore (crates/map-shaders, crates/map-assets, crates/map-style-file), with a [patch] in Cargo.toml naming your checkout, or run `npm run core -- --force` to discard it.");
        return ExitCode::FAILURE;
    }

    for path in &changed {
        let file = package.join(path);
        let written = fs::create_dir_all(file.parent().expect("a file has a directory")).and_then(|()| fs::write(&file, core[*path]));
        if let Err(error) = written {
            eprintln!("{}: {error}", file.display());
            return ExitCode::FAILURE;
        }
    }
    for path in &extra {
        let file = package.join(path);
        if let Err(error) = fs::remove_file(&file) {
            eprintln!("{}: {error}", file.display());
            return ExitCode::FAILURE;
        }
    }
    let mut record = String::from("# The files crates/core-sync wrote, by their path under packages/immersive-map, a hash of each: it replaces only a copy that is still what it wrote.\n");
    for (path, bytes) in &core {
        record.push_str(&format!("{:016x} {path}\n", hash(bytes)));
    }
    if let Err(error) = fs::write(&synced_file, record) {
        eprintln!("{}: {error}", synced_file.display());
        return ExitCode::FAILURE;
    }
    println!("{} from ImmersiveMapCore: {} written, {} removed", counted(), changed.len(), extra.len());
    if mode == Mode::Force && !kept.is_empty() {
        println!("discarded the changes made here to: {}", kept.join(", "));
    }
    ExitCode::SUCCESS
}
