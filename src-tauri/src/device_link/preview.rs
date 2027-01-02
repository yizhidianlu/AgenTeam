use super::*;
use image::ImageFormat;
const LIMIT: &str = "PREVIEW_LIMIT";
const INVALID: &str = "UNSUPPORTED";

fn png(data: &[u8]) -> Res<()> {
    let mut bytes = data.get(8..).ok_or(INVALID)?;
    let mut header = false;
    let mut content = false;
    while bytes.len() >= 12 {
        let len = u32::from_be_bytes(bytes[..4].try_into().map_err(|_| INVALID)?) as usize;
        let chunk = bytes
            .get(..len.checked_add(12).ok_or(LIMIT)?)
            .ok_or(INVALID)?;
        match &chunk[4..8] {
            b"IHDR" if !header && len == 13 => {
                if chunk[16] != 8
                    || !matches!(chunk[17], 0 | 2 | 3 | 4 | 6)
                    || chunk[18..21] != [0; 3]
                {
                    return Err(LIMIT);
                }
                header = true;
            }
            b"PLTE" if header && !content && len <= 768 => (),
            b"tRNS" if header && !content && len <= 256 => (),
            b"IDAT" if header => content = true,
            b"IEND" if content && len == 0 && bytes.len() == 12 => return Ok(()),
            b"acTL" | b"fcTL" | b"fdAT" => return Err(LIMIT),
            _ => return Err(INVALID),
        }
        bytes = &bytes[chunk.len()..];
    }
    Err(INVALID)
}
fn jpeg(data: &[u8]) -> Res<()> {
    let mut bytes = data.get(2..).ok_or(INVALID)?;
    let mut baseline = false;
    while bytes.len() >= 4 && bytes[0] == 255 {
        let size = u16::from_be_bytes([bytes[2], bytes[3]]) as usize;
        if size < 2 {
            return Err(INVALID);
        }
        let part = bytes.get(..size + 2).ok_or(INVALID)?;
        match bytes[1] {
            0xc0 if !baseline
                && size >= 11
                && part[4] == 8
                && matches!(part[9], 1 | 3)
                && size == 8 + 3 * part[9] as usize =>
            {
                if part[10..]
                    .chunks_exact(3)
                    .any(|p| !matches!(p[1], 0x11 | 0x21 | 0x22 | 0x12))
                {
                    return Err(LIMIT);
                }
                baseline = true
            }
            0xc2 => return Err(LIMIT),
            0xc4 | 0xdb | 0xdd => (),
            0xe0 if part.get(4..9) == Some(b"JFIF\0") => (),
            0xda if baseline => {
                bytes = &bytes[part.len()..];
                while let Some(i) = bytes.iter().position(|b| *b == 255) {
                    bytes = &bytes[i + 1..];
                    match bytes.first() {
                        Some(0 | 0xd0..=0xd7) => bytes = &bytes[1..],
                        Some(0xd9) if bytes.len() == 1 => return Ok(()),
                        _ => return Err(INVALID),
                    }
                }
                return Err(INVALID);
            }
            _ => return Err(INVALID),
        }
        bytes = &bytes[part.len()..];
    }
    Err(INVALID)
}
fn webp(data: &[u8]) -> Res<()> {
    if matches!(data.get(12..16), Some(b"ANIM" | b"ANMF"))
        || (data.get(12..16) == Some(b"VP8X") && data.get(20).is_some_and(|v| v & 2 != 0))
    {
        return Err(LIMIT);
    }
    if data.len() < 20 || !matches!(&data[12..16], b"VP8 " | b"VP8L") {
        return Err(INVALID);
    }
    let len = |i| u32::from_le_bytes([data[i], data[i + 1], data[i + 2], data[i + 3]]) as u64;
    if len(4) + 8 != data.len() as u64 || len(16).next_multiple_of(2) + 20 != data.len() as u64 {
        return Err(INVALID);
    }
    Ok(())
}
pub(super) fn decode(name: &str, data: &[u8]) -> Res<(u32, u32, Zeroizing<Vec<u8>>)> {
    if data.len() > 8 << 20 {
        return Err(LIMIT);
    }
    let format = match name
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase())
        .as_deref()
    {
        Some("png") => ImageFormat::Png,
        Some("jpg" | "jpeg") => ImageFormat::Jpeg,
        Some("webp") => ImageFormat::WebP,
        _ => return Err(INVALID),
    };
    if image::guess_format(data).ok() != Some(format) {
        return Err(INVALID);
    }
    match format {
        ImageFormat::Png => png(data)?,
        ImageFormat::Jpeg => jpeg(data)?,
        ImageFormat::WebP => webp(data)?,
        _ => return Err(INVALID),
    }
    if format != ImageFormat::Png
        || data[25] != 6
        || data.windows(4).any(|s| s == b"tRNS" || s == b"PLTE")
    {
        return bounded_decode(format, data);
    }
    let w = u32::from_be_bytes(data[16..20].try_into().map_err(|_| INVALID)?);
    let h = u32::from_be_bytes(data[20..24].try_into().map_err(|_| INVALID)?);
    if w == 0 || h == 0 || w > 4096 || h > 4096 || w * h > 4194304 {
        return Err(LIMIT);
    }
    // Restricted RGBA8 PNG. One bounded output buffer including filter bytes,
    // input borrowed, no metadata decoding. zlib uses a 32 KiB sliding window.
    let stride = w as usize * 4;
    let size = (stride + 1) * h as usize;
    let mut rgba = Zeroizing::new(vec![0u8; size + 1]);
    let mut z = flate2::Decompress::new(true);
    let mut ended = false;
    let mut bytes = &data[8..];
    while !bytes.is_empty() {
        let n = u32::from_be_bytes(bytes[..4].try_into().map_err(|_| INVALID)?) as usize;
        let mut crc = flate2::Crc::new();
        crc.update(&bytes[4..8 + n]);
        if crc.sum().to_be_bytes() != bytes[8 + n..12 + n] {
            return Err(INVALID);
        }
        if &bytes[4..8] == b"IDAT" {
            if ended {
                return Err(INVALID);
            }
            let offset = z.total_out() as usize;
            let input = z.total_in();
            ended = z
                .decompress(
                    &bytes[8..8 + n],
                    &mut rgba[offset..],
                    flate2::FlushDecompress::None,
                )
                .map_err(|_| INVALID)?
                == flate2::Status::StreamEnd;
            if z.total_in() - input != n as u64 || z.total_out() > size as u64 {
                return Err(INVALID);
            }
        }
        bytes = &bytes[n + 12..];
    }
    if !ended || z.total_out() != size as u64 {
        return Err(INVALID);
    }
    for row in 0..h as usize {
        let start = row * stride;
        let filter = rgba[start + row];
        for col in 0..stride {
            let pos = start + col;
            let a = if col >= 4 { rgba[pos - 4] } else { 0 };
            let b = if row > 0 { rgba[pos - stride] } else { 0 };
            let c = if row > 0 && col >= 4 {
                rgba[pos - stride - 4]
            } else {
                0
            };
            let prior = match filter {
                0 => 0,
                1 => a,
                2 => b,
                3 => ((a as u16 + b as u16) / 2) as u8,
                4 => {
                    let p = a as i16 + b as i16 - c as i16;
                    let (da, db, dc) = (
                        (p - a as i16).abs(),
                        (p - b as i16).abs(),
                        (p - c as i16).abs(),
                    );
                    if da <= db && da <= dc {
                        a
                    } else if db <= dc {
                        b
                    } else {
                        c
                    }
                }
                _ => return Err(INVALID),
            };
            rgba[pos] = rgba[pos + row + 1].wrapping_add(prior);
        }
    }
    rgba[stride * h as usize..].fill(0);
    rgba.truncate(stride * h as usize);
    Ok((w, h, rgba))
}
#[test]
fn png_bounds() {
    use image::ImageEncoder;
    let mut data = Vec::new();
    image::codecs::png::PngEncoder::new(&mut data)
        .write_image(&[0, 0, 0, 255], 1, 1, image::ExtendedColorType::Rgba8)
        .unwrap();
    assert_eq!(&*decode("a.png", &data).unwrap().2, &[0, 0, 0, 255]);
    assert!(decode("a.jpg", &data).is_err());
    let mut animated = data.clone();
    animated.splice(33..33, b"\0\0\0\0acTL\0\0\0\0".iter().copied());
    assert_eq!(decode("a.png", &animated), Err(LIMIT));
    let mut huge = data.clone();
    huge[16..20].copy_from_slice(&u32::MAX.to_be_bytes());
    assert_eq!(decode("a.png", &huge), Err(LIMIT));
    data.push(0);
    assert!(decode("a.png", &data).is_err());
}

#[test]
fn ordinary_static_formats() {
    use image::{
        codecs::{jpeg::JpegEncoder, png::PngEncoder, webp::WebPEncoder},
        ExtendedColorType, ImageEncoder,
    };
    let mut gray = vec![];
    PngEncoder::new(&mut gray)
        .write_image(&[37; 16], 4, 4, ExtendedColorType::L8)
        .unwrap();
    let mut rgb = vec![];
    PngEncoder::new(&mut rgb)
        .write_image(&[13; 48], 4, 4, ExtendedColorType::Rgb8)
        .unwrap();
    let mut jpg = vec![];
    JpegEncoder::new(&mut jpg)
        .write_image(&[61; 48], 4, 4, ExtendedColorType::Rgb8)
        .unwrap();
    let mut webp = vec![];
    WebPEncoder::new_lossless(&mut webp)
        .write_image(&[99; 48], 4, 4, ExtendedColorType::Rgb8)
        .unwrap();
    for (name, mut bytes) in [
        ("gray.png", gray),
        ("rgb.png", rgb),
        ("test.jpeg", jpg),
        ("test.webp", webp),
    ] {
        let (w, h, pixels) = decode(name, &bytes).unwrap_or_else(|e| panic!("{name}: {e}"));
        assert_eq!((w, h, pixels.len()), (4, 4, 64));
        assert!(pixels.chunks_exact(4).all(|px| px[3] == 255));
        bytes.extend(b"end");
        assert!(decode(name, &bytes).is_err());
    }
}

// Reject VP8L streams that could expand into a large number of independent
// Huffman groups. Accept no transform or green subtraction with an optional
// single-value predictor. Bits are packed little-endian (WebP lossless §4).
fn simple_lossless(bytes: &[u8]) -> bool {
    let mut bits = 0u64;
    for (i, b) in bytes.iter().take(8).enumerate() {
        bits |= u64::from(*b) << (8 * i)
    }
    let mut n = bytes.len().min(8) * 8;
    if bits & 7 == 5 {
        bits >>= 3;
        n -= 3;
    }
    if bits & 1 != 0 {
        let predictor = 0b111001u64 | (0b10101 << 7) | (0x1111 << 18);
        if n < 37 || bits & ((1 << 34) - 1) != predictor {
            return false;
        }
        bits >>= 34;
        n -= 34;
    }
    n >= 3 && bits & 7 == 0
}
fn bounded_decode(format: ImageFormat, data: &[u8]) -> Res<(u32, u32, Zeroizing<Vec<u8>>)> {
    let (w, h, per_pixel) = match format {
        ImageFormat::Png => (
            u32::from_be_bytes(data[16..20].try_into().map_err(|_| INVALID)?),
            u32::from_be_bytes(data[20..24].try_into().map_err(|_| INVALID)?),
            8u64,
        ),
        ImageFormat::Jpeg => {
            let mut p = 2;
            loop {
                let head = data.get(p..p + 4).ok_or(INVALID)?;
                if head[1] == 0xc0 {
                    let dims = data.get(p + 5..p + 9).ok_or(INVALID)?;
                    break (
                        u16::from_be_bytes([dims[2], dims[3]]) as u32,
                        u16::from_be_bytes([dims[0], dims[1]]) as u32,
                        32,
                    );
                }
                p += 2 + u16::from_be_bytes([head[2], head[3]]) as usize;
            }
        }
        ImageFormat::WebP if data[12..16] == *b"VP8L" => {
            if data.get(20) != Some(&47) || data.len() < 26 || !simple_lossless(&data[25..]) {
                return Err(LIMIT);
            }
            let header = u32::from_le_bytes(data[21..25].try_into().map_err(|_| INVALID)?);
            if header >> 29 != 0 {
                return Err(INVALID);
            }
            ((header & 16383) + 1, ((header >> 14) & 16383) + 1, 32)
        }
        ImageFormat::WebP => {
            if data.len() < 30 || data[23..26] != [157, 1, 42] || data[20] & 1 != 0 {
                return Err(INVALID);
            }
            let dim = |i| u16::from_le_bytes([data[i], data[i + 1]]) as u32;
            (dim(26), dim(28), 48)
        }
        _ => return Err(INVALID),
    };
    if w == 0 || h == 0 || w > 4096 || h > 4096 || w * h > 4194304 {
        return Err(LIMIT);
    }
    // Reserve two compressed copies, 8 MiB for tables, row and entropy
    // scratch, padded planes and conversion, plus RGBA8 output.
    let pixels = u64::from(w * h);
    let reserve = 2 * data.len() as u64
        + (8 << 20)
        + u64::from(w.next_multiple_of(16)) * u64::from(h.next_multiple_of(16)) * per_pixel;
    if reserve + pixels * 4 > 32 << 20 {
        return Err(LIMIT);
    }
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(w);
    limits.max_image_height = Some(h);
    limits.max_alloc = Some((32 << 20) - data.len() as u64 - pixels * 4);
    let mut reader = image::ImageReader::with_format(std::io::Cursor::new(data), format);
    reader.limits(limits);
    let decoded = reader.decode().map_err(|_| INVALID)?;
    if decoded.width() != w || decoded.height() != h {
        return Err(INVALID);
    }
    Ok((w, h, Zeroizing::new(decoded.into_rgba8().into_raw())))
}
