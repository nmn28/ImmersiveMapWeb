// Copyright (c) 2025-2026 Endure / ImmersiveMapWeb.
// SPDX-License-Identifier: MIT

//! Binary `.immkit` (`IMKT` v1 and range-friendly v2) reader and chunk decoder,
//! matching ImmersiveMapCore's `map-render::endure::immkit` binary layout.

use std::io::Read;

use flate2::read::DeflateDecoder;
use serde::Serialize;

/// Float count per kit tile vertex (`pos3 + normal3 + uv2`).
pub const KIT_TILE_VERTEX_FLOATS: usize = 8;
/// Byte stride per kit tile vertex (`32` bytes).
pub const KIT_TILE_VERTEX_STRIDE: u64 = (KIT_TILE_VERTEX_FLOATS * 4) as u64;
/// Byte stride per `u32` triangle index.
pub const INDEX_STRIDE: usize = 4;

/// Uncompressed raw payload / directory block.
pub const IMMKIT_CODEC_RAW: u32 = 0;
/// RFC 1951 raw DEFLATE compressed payload / directory block.
pub const IMMKIT_CODEC_DEFLATE_RAW: u32 = 1;

const MAGIC: [u8; 4] = *b"IMKT";
const V1_HEADER_BYTES: usize = 24;
const V1_MODULE_ENTRY_BYTES: usize = 64;
const V2_HEADER_BYTES: usize = 32;
const V2_DIR_HEADER_BYTES: usize = 8;
const V2_DIR_ENTRY_BYTES: usize = 72;
const BLOCK_ALIGNMENT: u64 = 256;

/// FNV-1a 64-bit hash (`basis = 0xcbf29ce484222325`, `prime = 0x100000001b3`).
pub fn fnv1a_64(bytes: &[u8]) -> u64 {
    const BASIS: u64 = 0xcbf2_9ce4_8422_2325;
    const PRIME: u64 = 0x0100_0000_01b3;
    let mut hash = BASIS;
    for &b in bytes {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(PRIME);
    }
    hash
}

fn u32_at(bytes: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]])
}

fn u64_at(bytes: &[u8], at: usize) -> u64 {
    u64::from_le_bytes([
        bytes[at],
        bytes[at + 1],
        bytes[at + 2],
        bytes[at + 3],
        bytes[at + 4],
        bytes[at + 5],
        bytes[at + 6],
        bytes[at + 7],
    ])
}

fn f32_at(bytes: &[u8], at: usize) -> f32 {
    f32::from_bits(u32_at(bytes, at))
}

fn inflate_deflate_raw_bounded(compressed: &[u8], expected_len: usize) -> Result<Vec<u8>, String> {
    let mut decoder = DeflateDecoder::new(compressed).take((expected_len as u64).saturating_add(1));
    let mut out = Vec::with_capacity(expected_len.min(16 * 1024 * 1024));
    decoder
        .read_to_end(&mut out)
        .map_err(|e| format!("failed to inflate immkit v2 deflate-raw stream: {e}"))?;
    if out.len() != expected_len {
        return Err(format!(
            "immkit v2 deflate-raw stream inflated to {} bytes, expected {expected_len}",
            out.len()
        ));
    }
    Ok(out)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImmKitV1Module {
    pub id: String,
    pub vertex_offset: u32,
    pub vertex_count: u32,
    pub std_index_offset: u32,
    pub std_index_count: u32,
    pub night_index_offset: u32,
    pub night_index_count: u32,
    pub aabb_min: [f32; 3],
    pub aabb_max: [f32; 3],
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImmKitV1Directory {
    pub modules: Vec<ImmKitV1Module>,
}

/// Parses and validates an `.immkit` v1 binary buffer without copying geometry data.
pub fn parse_v1(bytes: &[u8]) -> Result<ImmKitV1Directory, String> {
    if bytes.len() < V1_HEADER_BYTES {
        return Err("the immkit file is shorter than its 24-byte header".to_owned());
    }
    if bytes[..4] != MAGIC {
        return Err("the immkit file does not start with the IMKT magic".to_owned());
    }
    let version = u32_at(bytes, 4);
    if version != 1 {
        return Err(format!("the immkit file is format version {version}, expected 1"));
    }
    let module_count = u32_at(bytes, 8);
    if module_count == 0 {
        return Err("the immkit file contains 0 modules".to_owned());
    }
    let string_table_offset = u32_at(bytes, 12);
    let string_table_bytes = u32_at(bytes, 16);

    let expected_str_offset = (V1_HEADER_BYTES as u64)
        .checked_add(u64::from(module_count) * (V1_MODULE_ENTRY_BYTES as u64))
        .ok_or_else(|| "the immkit module table size overflows".to_owned())?;
    if u64::from(string_table_offset) != expected_str_offset {
        return Err(format!(
            "string_table_offset {string_table_offset} does not equal expected {expected_str_offset}"
        ));
    }
    let string_table_end = u64::from(string_table_offset)
        .checked_add(u64::from(string_table_bytes))
        .ok_or_else(|| "the immkit string table bounds overflow".to_owned())?;
    if string_table_end > bytes.len() as u64 {
        return Err("the immkit file is shorter than its string table".to_owned());
    }
    let string_table = &bytes[string_table_offset as usize..string_table_end as usize];
    let file_len = bytes.len() as u64;
    let mut modules = Vec::with_capacity(module_count as usize);

    for index in 0..module_count as usize {
        let at = V1_HEADER_BYTES + index * V1_MODULE_ENTRY_BYTES;
        let id_hash = u64_at(bytes, at);
        let name_offset = u32_at(bytes, at + 8);
        let name_len = u32_at(bytes, at + 12);
        let vertex_offset = u32_at(bytes, at + 16);
        let vertex_count = u32_at(bytes, at + 20);
        let std_index_offset = u32_at(bytes, at + 24);
        let std_index_count = u32_at(bytes, at + 28);
        let night_index_offset = u32_at(bytes, at + 32);
        let night_index_count = u32_at(bytes, at + 36);
        let aabb_min = [f32_at(bytes, at + 40), f32_at(bytes, at + 44), f32_at(bytes, at + 48)];
        let aabb_max = [f32_at(bytes, at + 52), f32_at(bytes, at + 56), f32_at(bytes, at + 60)];

        let name_end = u64::from(name_offset)
            .checked_add(u64::from(name_len))
            .ok_or_else(|| format!("module {index} name bounds overflow"))?;
        if name_end > u64::from(string_table_bytes) {
            return Err(format!("module {index} name lies outside the string table"));
        }
        let id = std::str::from_utf8(&string_table[name_offset as usize..name_end as usize])
            .map_err(|_| format!("module {index} name is not valid UTF-8"))?
            .to_owned();
        let computed_hash = fnv1a_64(id.as_bytes());
        if computed_hash != id_hash {
            return Err(format!(
                "module {index} ('{id}') id_hash {id_hash:#018x} does not match FNV-1a {computed_hash:#018x}"
            ));
        }
        if vertex_count == 0 {
            return Err(format!("module {index} ('{id}') has 0 vertices"));
        }
        if vertex_offset == 0 || !u64::from(vertex_offset).is_multiple_of(BLOCK_ALIGNMENT) {
            return Err(format!(
                "module {index} ('{id}') vertex_offset {vertex_offset} is not 256-byte aligned"
            ));
        }
        let vertex_end = u64::from(vertex_offset)
            .checked_add(u64::from(vertex_count) * KIT_TILE_VERTEX_STRIDE)
            .ok_or_else(|| format!("module {index} ('{id}') vertex block overflows"))?;
        if u64::from(vertex_offset) < string_table_end || vertex_end > file_len {
            return Err(format!("module {index} ('{id}') vertex block lies outside the file"));
        }
        if !std_index_count.is_multiple_of(3) {
            return Err(format!(
                "module {index} ('{id}') std_index_count {std_index_count} is not a multiple of 3"
            ));
        }
        if !night_index_count.is_multiple_of(3) {
            return Err(format!(
                "module {index} ('{id}') night_index_count {night_index_count} is not a multiple of 3"
            ));
        }
        if u64::from(std_index_count) + u64::from(night_index_count) == 0 {
            return Err(format!("module {index} ('{id}') has 0 std and night indices"));
        }

        let validate_indices = |label: &str, offset: u32, count: u32| -> Result<(), String> {
            if count == 0 {
                if offset != 0 {
                    return Err(format!(
                        "module {index} ('{id}') {label}_index_offset must be 0 when count is 0"
                    ));
                }
                return Ok(());
            }
            if offset == 0 || !u64::from(offset).is_multiple_of(BLOCK_ALIGNMENT) {
                return Err(format!(
                    "module {index} ('{id}') {label}_index_offset {offset} is not 256-byte aligned"
                ));
            }
            let byte_len = u64::from(count) * (INDEX_STRIDE as u64);
            let end = u64::from(offset)
                .checked_add(byte_len)
                .ok_or_else(|| format!("module {index} ('{id}') {label} index block overflows"))?;
            if u64::from(offset) < string_table_end || end > file_len {
                return Err(format!(
                    "module {index} ('{id}') {label} index block lies outside the file"
                ));
            }
            for chunk in bytes[offset as usize..end as usize].chunks_exact(4) {
                let v = u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
                if v >= vertex_count {
                    return Err(format!(
                        "module {index} ('{id}') {label} index names vertex {v} of {vertex_count}"
                    ));
                }
            }
            Ok(())
        };
        validate_indices("std", std_index_offset, std_index_count)?;
        validate_indices("night", night_index_offset, night_index_count)?;

        for axis in 0..3 {
            if !aabb_min[axis].is_finite()
                || !aabb_max[axis].is_finite()
                || aabb_min[axis] > aabb_max[axis]
            {
                return Err(format!("module {index} ('{id}') has invalid AABB on axis {axis}"));
            }
        }

        modules.push(ImmKitV1Module {
            id,
            vertex_offset,
            vertex_count,
            std_index_offset,
            std_index_count,
            night_index_offset,
            night_index_count,
            aabb_min,
            aabb_max,
        });
    }

    Ok(ImmKitV1Directory { modules })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImmKitV2Header {
    pub module_count: u32,
    pub dir_codec: u32,
    pub dir_offset: u32,
    pub dir_compressed_bytes: u32,
    pub dir_uncompressed_bytes: u32,
    pub dir_end_offset: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImmKitV2DirEntry {
    pub id: String,
    pub payload_offset: u64,
    pub compressed_bytes: u32,
    pub uncompressed_bytes: u32,
    pub vertex_count: u32,
    pub std_index_count: u32,
    pub night_index_count: u32,
    pub module_codec: u32,
    pub aabb_min: [f32; 3],
    pub aabb_max: [f32; 3],
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImmKitV2Directory {
    pub header: ImmKitV2Header,
    pub modules: Vec<ImmKitV2DirEntry>,
}

/// Parses and validates the 32-byte `.immkit` v2 header.
pub fn parse_v2_header(bytes: &[u8]) -> Result<ImmKitV2Header, String> {
    if bytes.len() < V2_HEADER_BYTES {
        return Err("the immkit v2 file is shorter than its 32-byte header".to_owned());
    }
    if bytes[..4] != MAGIC {
        return Err("the immkit v2 file does not start with the IMKT magic".to_owned());
    }
    let version = u32_at(bytes, 4);
    if version != 2 {
        return Err(format!("the immkit file is format version {version}, expected 2"));
    }
    let module_count = u32_at(bytes, 8);
    if module_count == 0 {
        return Err("the immkit v2 file contains 0 modules".to_owned());
    }
    let dir_codec = u32_at(bytes, 12);
    if dir_codec != IMMKIT_CODEC_RAW && dir_codec != IMMKIT_CODEC_DEFLATE_RAW {
        return Err(format!("unsupported immkit v2 dir_codec {dir_codec}"));
    }
    let dir_offset = u32_at(bytes, 16);
    if dir_offset != V2_HEADER_BYTES as u32 {
        return Err(format!(
            "immkit v2 dir_offset {dir_offset} does not equal expected {V2_HEADER_BYTES}"
        ));
    }
    let dir_compressed_bytes = u32_at(bytes, 20);
    let dir_uncompressed_bytes = u32_at(bytes, 24);
    if dir_compressed_bytes == 0 {
        return Err("immkit v2 dir_compressed_bytes is 0".to_owned());
    }
    if (dir_uncompressed_bytes as usize) < V2_DIR_HEADER_BYTES {
        return Err("immkit v2 dir_uncompressed_bytes is shorter than directory header".to_owned());
    }
    if dir_codec == IMMKIT_CODEC_RAW && dir_compressed_bytes != dir_uncompressed_bytes {
        return Err(format!(
            "immkit v2 raw directory compressed size {dir_compressed_bytes} != uncompressed size {dir_uncompressed_bytes}"
        ));
    }
    let dir_end_offset = u64::from(dir_offset) + u64::from(dir_compressed_bytes);
    Ok(ImmKitV2Header {
        module_count,
        dir_codec,
        dir_offset,
        dir_compressed_bytes,
        dir_uncompressed_bytes,
        dir_end_offset,
    })
}

fn expected_v2_payload_bytes(
    vertex_count: u32,
    std_index_count: u32,
    night_index_count: u32,
) -> Result<usize, String> {
    if vertex_count == 0 {
        return Err("immkit v2 chunk has 0 vertices".to_owned());
    }
    if !std_index_count.is_multiple_of(3) {
        return Err(format!(
            "immkit v2 chunk std_index_count {std_index_count} is not a multiple of 3"
        ));
    }
    if !night_index_count.is_multiple_of(3) {
        return Err(format!(
            "immkit v2 chunk night_index_count {night_index_count} is not a multiple of 3"
        ));
    }
    if u64::from(std_index_count) + u64::from(night_index_count) == 0 {
        return Err("immkit v2 chunk has 0 std and night indices".to_owned());
    }
    let v_bytes = u64::from(vertex_count)
        .checked_mul(KIT_TILE_VERTEX_STRIDE)
        .ok_or_else(|| "immkit v2 vertex byte size overflows".to_owned())?;
    let s_bytes = u64::from(std_index_count)
        .checked_mul(INDEX_STRIDE as u64)
        .ok_or_else(|| "immkit v2 std index byte size overflows".to_owned())?;
    let n_bytes = u64::from(night_index_count)
        .checked_mul(INDEX_STRIDE as u64)
        .ok_or_else(|| "immkit v2 night index byte size overflows".to_owned())?;
    let total = v_bytes
        .checked_add(s_bytes)
        .and_then(|v| v.checked_add(n_bytes))
        .ok_or_else(|| "immkit v2 payload byte size overflows".to_owned())?;
    usize::try_from(total).map_err(|_| "immkit v2 payload byte size overflows usize".to_owned())
}

/// Parses the 32-byte header and inflates + validates the `.immkit` v2 directory block.
pub fn parse_v2_directory(bytes: &[u8]) -> Result<ImmKitV2Directory, String> {
    let header = parse_v2_header(bytes)?;
    let dir_end = header.dir_end_offset;
    if (bytes.len() as u64) < dir_end {
        return Err(format!(
            "immkit v2 prefix is {} bytes, need at least {dir_end} bytes for directory",
            bytes.len()
        ));
    }
    let dir_compressed = &bytes[header.dir_offset as usize..dir_end as usize];
    let owned_dir: Vec<u8>;
    let dir_bytes: &[u8] = match header.dir_codec {
        IMMKIT_CODEC_RAW => dir_compressed,
        IMMKIT_CODEC_DEFLATE_RAW => {
            owned_dir = inflate_deflate_raw_bounded(dir_compressed, header.dir_uncompressed_bytes as usize)?;
            &owned_dir
        }
        other => return Err(format!("unsupported immkit v2 dir_codec {other}")),
    };

    if dir_bytes.len() < V2_DIR_HEADER_BYTES {
        return Err("immkit v2 directory is shorter than its 8-byte header".to_owned());
    }

    let string_table_offset = u32_at(dir_bytes, 0);
    let string_table_bytes = u32_at(dir_bytes, 4);
    let expected_str_offset = (V2_DIR_HEADER_BYTES as u64)
        .checked_add(u64::from(header.module_count) * (V2_DIR_ENTRY_BYTES as u64))
        .ok_or_else(|| "immkit v2 directory table size overflows".to_owned())?;
    if u64::from(string_table_offset) != expected_str_offset {
        return Err(format!(
            "immkit v2 string_table_offset {string_table_offset} does not equal expected {expected_str_offset}"
        ));
    }
    let string_table_end = u64::from(string_table_offset)
        .checked_add(u64::from(string_table_bytes))
        .ok_or_else(|| "immkit v2 string table bounds overflow".to_owned())?;
    if string_table_end > dir_bytes.len() as u64 {
        return Err("immkit v2 directory is shorter than its string table".to_owned());
    }
    let string_table = &dir_bytes[string_table_offset as usize..string_table_end as usize];

    let mut modules = Vec::with_capacity(header.module_count as usize);
    for index in 0..header.module_count as usize {
        let at = V2_DIR_HEADER_BYTES + index * V2_DIR_ENTRY_BYTES;
        let id_hash = u64_at(dir_bytes, at);
        let name_offset = u32_at(dir_bytes, at + 8);
        let name_len = u32_at(dir_bytes, at + 12);
        let payload_offset = u64_at(dir_bytes, at + 16);
        let compressed_bytes = u32_at(dir_bytes, at + 24);
        let uncompressed_bytes = u32_at(dir_bytes, at + 28);
        let vertex_count = u32_at(dir_bytes, at + 32);
        let std_index_count = u32_at(dir_bytes, at + 36);
        let night_index_count = u32_at(dir_bytes, at + 40);
        let module_codec = u32_at(dir_bytes, at + 44);
        let aabb_min = [f32_at(dir_bytes, at + 48), f32_at(dir_bytes, at + 52), f32_at(dir_bytes, at + 56)];
        let aabb_max = [f32_at(dir_bytes, at + 60), f32_at(dir_bytes, at + 64), f32_at(dir_bytes, at + 68)];

        let name_end = u64::from(name_offset)
            .checked_add(u64::from(name_len))
            .ok_or_else(|| format!("immkit v2 module {index} name bounds overflow"))?;
        if name_end > u64::from(string_table_bytes) {
            return Err(format!("immkit v2 module {index} name lies outside the string table"));
        }
        let id = std::str::from_utf8(&string_table[name_offset as usize..name_end as usize])
            .map_err(|_| format!("immkit v2 module {index} name is not valid UTF-8"))?
            .to_owned();
        let computed_hash = fnv1a_64(id.as_bytes());
        if computed_hash != id_hash {
            return Err(format!(
                "immkit v2 module {index} ('{id}') id_hash {id_hash:#018x} does not match FNV-1a {computed_hash:#018x}"
            ));
        }
        if payload_offset == 0 || !payload_offset.is_multiple_of(BLOCK_ALIGNMENT) {
            return Err(format!(
                "immkit v2 module {index} ('{id}') payload_offset {payload_offset} is not 256-byte aligned"
            ));
        }
        if payload_offset < dir_end {
            return Err(format!(
                "immkit v2 module {index} ('{id}') payload_offset {payload_offset} overlaps directory (ends at {dir_end})"
            ));
        }
        if module_codec != IMMKIT_CODEC_RAW && module_codec != IMMKIT_CODEC_DEFLATE_RAW {
            return Err(format!(
                "immkit v2 module {index} ('{id}') has unsupported module_codec {module_codec}"
            ));
        }
        if compressed_bytes == 0 {
            return Err(format!(
                "immkit v2 module {index} ('{id}') has 0 compressed_bytes"
            ));
        }
        let expected_uncompressed =
            expected_v2_payload_bytes(vertex_count, std_index_count, night_index_count)?;
        if u64::from(uncompressed_bytes) != expected_uncompressed as u64 {
            return Err(format!(
                "immkit v2 module {index} ('{id}') uncompressed_bytes {uncompressed_bytes} != expected {expected_uncompressed}"
            ));
        }
        if module_codec == IMMKIT_CODEC_RAW && compressed_bytes != uncompressed_bytes {
            return Err(format!(
                "immkit v2 module {index} ('{id}') raw compressed_bytes {compressed_bytes} != uncompressed_bytes {uncompressed_bytes}"
            ));
        }
        for axis in 0..3 {
            if !aabb_min[axis].is_finite()
                || !aabb_max[axis].is_finite()
                || aabb_min[axis] > aabb_max[axis]
            {
                return Err(format!(
                    "immkit v2 module {index} ('{id}') has invalid AABB on axis {axis}"
                ));
            }
        }

        modules.push(ImmKitV2DirEntry {
            id,
            payload_offset,
            compressed_bytes,
            uncompressed_bytes,
            vertex_count,
            std_index_count,
            night_index_count,
            module_codec,
            aabb_min,
            aabb_max,
        });
    }

    Ok(ImmKitV2Directory { header, modules })
}

/// Decodes and validates one `.immkit` v2 module chunk (`codec == 0` raw or `codec == 1` deflate-raw).
pub fn decode_v2_chunk(
    vertex_count: u32,
    std_index_count: u32,
    night_index_count: u32,
    codec: u32,
    chunk_bytes: &[u8],
) -> Result<Vec<u8>, String> {
    let expected = expected_v2_payload_bytes(vertex_count, std_index_count, night_index_count)?;
    let decoded = match codec {
        IMMKIT_CODEC_RAW => {
            if chunk_bytes.len() != expected {
                return Err(format!(
                    "immkit v2 raw chunk is {} bytes, expected {expected}",
                    chunk_bytes.len()
                ));
            }
            chunk_bytes.to_vec()
        }
        IMMKIT_CODEC_DEFLATE_RAW => inflate_deflate_raw_bounded(chunk_bytes, expected)?,
        other => return Err(format!("unsupported immkit v2 module codec {other}")),
    };
    let v_bytes = vertex_count as usize * KIT_TILE_VERTEX_STRIDE as usize;
    for chunk in decoded[v_bytes..expected].chunks_exact(4) {
        let idx = u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        if idx >= vertex_count {
            return Err(format!(
                "immkit v2 chunk index names vertex {idx} of {vertex_count}"
            ));
        }
    }
    Ok(decoded)
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::Compression;
    use flate2::write::DeflateEncoder;
    use std::io::Write;

    fn deflate_raw(raw: &[u8]) -> Vec<u8> {
        let mut enc = DeflateEncoder::new(Vec::new(), Compression::default());
        enc.write_all(raw).expect("deflate write");
        enc.finish().expect("deflate finish")
    }

    fn align_up(v: usize, a: usize) -> usize {
        let r = v % a;
        if r == 0 { v } else { v + (a - r) }
    }

    fn build_v1_sample() -> Vec<u8> {
        let id = b"chalet_a";
        let str_off = (V1_HEADER_BYTES + V1_MODULE_ENTRY_BYTES) as u32;
        let mut out = vec![0u8; str_off as usize];
        out.extend_from_slice(id);
        out[0..4].copy_from_slice(&MAGIC);
        out[4..8].copy_from_slice(&1u32.to_le_bytes());
        out[8..12].copy_from_slice(&1u32.to_le_bytes());
        out[12..16].copy_from_slice(&str_off.to_le_bytes());
        out[16..20].copy_from_slice(&(id.len() as u32).to_le_bytes());

        out.resize(align_up(out.len(), BLOCK_ALIGNMENT as usize), 0);
        let v_off = out.len() as u32;
        for f in [
            -1.0f32, -1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0,
             1.0, -1.0, 0.0, 0.0, 0.0, 1.0, 1.0, 0.0,
             1.0,  1.0, 3.0, 0.0, 0.0, 1.0, 1.0, 1.0,
        ] {
            out.extend_from_slice(&f.to_le_bytes());
        }
        out.resize(align_up(out.len(), BLOCK_ALIGNMENT as usize), 0);
        let std_off = out.len() as u32;
        for i in [0u32, 1, 2] {
            out.extend_from_slice(&i.to_le_bytes());
        }

        let at = V1_HEADER_BYTES;
        out[at..at + 8].copy_from_slice(&fnv1a_64(id).to_le_bytes());
        out[at + 8..at + 12].copy_from_slice(&0u32.to_le_bytes());
        out[at + 12..at + 16].copy_from_slice(&(id.len() as u32).to_le_bytes());
        out[at + 16..at + 20].copy_from_slice(&v_off.to_le_bytes());
        out[at + 20..at + 24].copy_from_slice(&3u32.to_le_bytes());
        out[at + 24..at + 28].copy_from_slice(&std_off.to_le_bytes());
        out[at + 28..at + 32].copy_from_slice(&3u32.to_le_bytes());
        out[at + 32..at + 36].copy_from_slice(&0u32.to_le_bytes());
        out[at + 36..at + 40].copy_from_slice(&0u32.to_le_bytes());
        for (i, v) in [-1.0f32, -1.0, 0.0].iter().enumerate() {
            out[at + 40 + i * 4..at + 44 + i * 4].copy_from_slice(&v.to_le_bytes());
        }
        for (i, v) in [1.0f32, 1.0, 3.0].iter().enumerate() {
            out[at + 52 + i * 4..at + 56 + i * 4].copy_from_slice(&v.to_le_bytes());
        }
        out
    }

    #[test]
    fn parses_v1_sample_cleanly() {
        let bytes = build_v1_sample();
        let parsed = parse_v1(&bytes).expect("valid v1");
        assert_eq!(parsed.modules.len(), 1);
        assert_eq!(parsed.modules[0].id, "chalet_a");
        assert_eq!(parsed.modules[0].vertex_count, 3);
        assert_eq!(parsed.modules[0].std_index_count, 3);
    }

    #[test]
    fn parses_v2_deflate_header_directory_and_chunk() {
        let id = b"shed_b";
        let mut raw_payload = Vec::new();
        for f in [
            0.0f32, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0,
            2.0, 0.0, 0.0, 0.0, 0.0, 1.0, 1.0, 0.0,
            2.0, 2.0, 4.0, 0.0, 0.0, 1.0, 1.0, 1.0,
        ] {
            raw_payload.extend_from_slice(&f.to_le_bytes());
        }
        for i in [0u32, 1, 2] {
            raw_payload.extend_from_slice(&i.to_le_bytes());
        }
        let comp_payload = deflate_raw(&raw_payload);
        let payload_offset = 256u64;

        let str_off = (V2_DIR_HEADER_BYTES + V2_DIR_ENTRY_BYTES) as u32;
        let mut dir_raw = vec![0u8; str_off as usize];
        dir_raw[0..4].copy_from_slice(&str_off.to_le_bytes());
        dir_raw[4..8].copy_from_slice(&(id.len() as u32).to_le_bytes());
        let at = V2_DIR_HEADER_BYTES;
        dir_raw[at..at + 8].copy_from_slice(&fnv1a_64(id).to_le_bytes());
        dir_raw[at + 8..at + 12].copy_from_slice(&0u32.to_le_bytes());
        dir_raw[at + 12..at + 16].copy_from_slice(&(id.len() as u32).to_le_bytes());
        dir_raw[at + 16..at + 24].copy_from_slice(&payload_offset.to_le_bytes());
        dir_raw[at + 24..at + 28].copy_from_slice(&(comp_payload.len() as u32).to_le_bytes());
        dir_raw[at + 28..at + 32].copy_from_slice(&(raw_payload.len() as u32).to_le_bytes());
        dir_raw[at + 32..at + 36].copy_from_slice(&3u32.to_le_bytes());
        dir_raw[at + 36..at + 40].copy_from_slice(&3u32.to_le_bytes());
        dir_raw[at + 40..at + 44].copy_from_slice(&0u32.to_le_bytes());
        dir_raw[at + 44..at + 48].copy_from_slice(&IMMKIT_CODEC_DEFLATE_RAW.to_le_bytes());
        for (i, v) in [0.0f32, 0.0, 0.0].iter().enumerate() {
            dir_raw[at + 48 + i * 4..at + 52 + i * 4].copy_from_slice(&v.to_le_bytes());
        }
        for (i, v) in [2.0f32, 2.0, 4.0].iter().enumerate() {
            dir_raw[at + 60 + i * 4..at + 64 + i * 4].copy_from_slice(&v.to_le_bytes());
        }
        dir_raw.extend_from_slice(id);
        let dir_comp = deflate_raw(&dir_raw);

        let mut file = vec![0u8; V2_HEADER_BYTES];
        file[0..4].copy_from_slice(&MAGIC);
        file[4..8].copy_from_slice(&2u32.to_le_bytes());
        file[8..12].copy_from_slice(&1u32.to_le_bytes());
        file[12..16].copy_from_slice(&IMMKIT_CODEC_DEFLATE_RAW.to_le_bytes());
        file[16..20].copy_from_slice(&(V2_HEADER_BYTES as u32).to_le_bytes());
        file[20..24].copy_from_slice(&(dir_comp.len() as u32).to_le_bytes());
        file[24..28].copy_from_slice(&(dir_raw.len() as u32).to_le_bytes());
        file.extend_from_slice(&dir_comp);
        file.resize(payload_offset as usize, 0);
        file.extend_from_slice(&comp_payload);

        let hdr = parse_v2_header(&file[..32]).expect("v2 header");
        assert_eq!(hdr.module_count, 1);
        let dir = parse_v2_directory(&file[..hdr.dir_end_offset as usize]).expect("v2 dir");
        assert_eq!(dir.modules.len(), 1);
        let m = &dir.modules[0];
        assert_eq!(m.id, "shed_b");
        let chunk = &file[m.payload_offset as usize..m.payload_offset as usize + m.compressed_bytes as usize];
        let decoded = decode_v2_chunk(m.vertex_count, m.std_index_count, m.night_index_count, m.module_codec, chunk)
            .expect("v2 chunk");
        assert_eq!(decoded, raw_payload);
    }
}
