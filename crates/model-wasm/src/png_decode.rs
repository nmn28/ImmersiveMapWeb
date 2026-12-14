// Copyright (c) 2025-2026 Endure / ImmersiveMapWeb.
// SPDX-License-Identifier: MIT

//! Byte-exact RGBA8 PNG decoder preserving unpremultiplied alpha channels
//! (e.g., procedural building facade glass masks where RGB must stay intact
//! even when alpha is 0 or low).

use std::io::Cursor;

use png::{ColorType, Decoder, Transformations};

/// Decodes a PNG byte buffer into exact unpremultiplied RGBA8 pixels.
pub fn decode_png_rgba_raw(bytes: &[u8]) -> Result<(u32, u32, Vec<u8>), String> {
    if bytes.is_empty() {
        return Err("PNG input is empty".to_owned());
    }
    let mut decoder = Decoder::new(Cursor::new(bytes));
    decoder.set_transformations(Transformations::EXPAND | Transformations::STRIP_16);
    let mut reader = decoder
        .read_info()
        .map_err(|e| format!("failed to parse PNG header: {e}"))?;
    let buf_size = reader
        .output_buffer_size()
        .ok_or_else(|| "PNG output buffer size overflow".to_owned())?;
    let mut buf = vec![0u8; buf_size];
    let info = reader
        .next_frame(&mut buf)
        .map_err(|e| format!("failed to decode PNG frame: {e}"))?;
    let raw = &buf[..info.buffer_size()];
    let pixel_count = (info.width as usize)
        .checked_mul(info.height as usize)
        .ok_or_else(|| "PNG dimensions overflow".to_owned())?;

    let rgba = match info.color_type {
        ColorType::Rgba => raw.to_vec(),
        ColorType::Rgb => {
            let mut out = Vec::with_capacity(pixel_count * 4);
            for rgb in raw.chunks_exact(3) {
                out.extend_from_slice(&[rgb[0], rgb[1], rgb[2], 255]);
            }
            out
        }
        ColorType::GrayscaleAlpha => {
            let mut out = Vec::with_capacity(pixel_count * 4);
            for ga in raw.chunks_exact(2) {
                out.extend_from_slice(&[ga[0], ga[0], ga[0], ga[1]]);
            }
            out
        }
        ColorType::Grayscale => {
            let mut out = Vec::with_capacity(pixel_count * 4);
            for &g in raw {
                out.extend_from_slice(&[g, g, g, 255]);
            }
            out
        }
        other => {
            return Err(format!("unexpected PNG color type after expansion: {other:?}"));
        }
    };

    if rgba.len() != pixel_count * 4 {
        return Err(format!(
            "decoded PNG byte length {} does not match {}x{}x4",
            rgba.len(),
            info.width,
            info.height
        ));
    }

    Ok((info.width, info.height, rgba))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn encode_rgba_png(width: u32, height: u32, rgba: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        {
            let mut enc = png::Encoder::new(&mut out, width, height);
            enc.set_color(ColorType::Rgba);
            enc.set_depth(png::BitDepth::Eight);
            let mut writer = enc.write_header().expect("png header");
            writer.write_image_data(rgba).expect("png data");
        }
        out
    }

    #[test]
    fn preserves_exact_unpremultiplied_rgba_bytes() {
        // Pixel 0 has alpha = 0 with non-zero RGB (would be destroyed by 2D canvas premultiplication).
        // Pixel 1 has alpha = 255 (glass mask = 1.0).
        let pixels = vec![
            180, 120, 60, 0, // opaque wall rgb with a=0
            40, 80, 160, 255, // glass pixel with a=255
            10, 20, 30, 1, // near-zero alpha with non-zero rgb
            255, 254, 253, 128, // mid alpha
        ];
        let png_bytes = encode_rgba_png(2, 2, &pixels);
        let (w, h, decoded) = decode_png_rgba_raw(&png_bytes).expect("decode rgba png");
        assert_eq!((w, h), (2, 2));
        assert_eq!(decoded, pixels);
    }

    #[test]
    fn expands_rgb_png_to_opaque_rgba() {
        let mut png_bytes = Vec::new();
        {
            let mut enc = png::Encoder::new(&mut png_bytes, 2, 1);
            enc.set_color(ColorType::Rgb);
            enc.set_depth(png::BitDepth::Eight);
            let mut writer = enc.write_header().expect("png header");
            writer.write_image_data(&[10, 20, 30, 40, 50, 60]).expect("png data");
        }
        let (w, h, decoded) = decode_png_rgba_raw(&png_bytes).expect("decode rgb png");
        assert_eq!((w, h), (2, 1));
        assert_eq!(decoded, vec![10, 20, 30, 255, 40, 50, 60, 255]);
    }

    #[test]
    fn rejects_empty_and_invalid_png() {
        assert!(decode_png_rgba_raw(&[]).is_err());
        assert!(decode_png_rgba_raw(b"not a png").is_err());
    }
}
