//! EXIF carried over to converted photos.
//!
//! The raw EXIF block (a little TIFF file) is copied with two fixes:
//! - Orientation is reset to 1 ("as stored") — mpegIO already rotated the pixels.
//! - Optionally, location is removed: the GPS directory is zeroed byte-for-byte (so no
//!   coordinates linger as orphaned data) and its pointer is taken out of IFD0.
//!
//! Anything malformed makes the whole block be dropped rather than copied half-understood.

use serde::{Deserialize, Serialize};

/// What happens to metadata (date, camera, location) when converting.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MetadataPolicy {
    /// Keep date taken, camera and lens info, etc.
    pub keep: bool,
    /// Remove GPS location even when keeping the rest.
    pub remove_location: bool,
}

impl Default for MetadataPolicy {
    fn default() -> Self {
        Self { keep: true, remove_location: true }
    }
}

/// Largest EXIF block we carry (a JPEG APP1 segment holds at most ~64 KB).
pub const MAX_EXIF: usize = 65_000;

const TAG_ORIENTATION: u16 = 0x0112;
const TAG_GPS_IFD: u16 = 0x8825;
const ENTRY: usize = 12;

#[derive(Clone, Copy)]
enum Endian {
    Little,
    Big,
}

struct Tiff<'a> {
    data: &'a mut [u8],
    endian: Endian,
}

impl Tiff<'_> {
    fn u16(&self, at: usize) -> Option<u16> {
        let b: [u8; 2] = self.data.get(at..at + 2)?.try_into().ok()?;
        Some(match self.endian {
            Endian::Little => u16::from_le_bytes(b),
            Endian::Big => u16::from_be_bytes(b),
        })
    }

    fn u32(&self, at: usize) -> Option<u32> {
        let b: [u8; 4] = self.data.get(at..at + 4)?.try_into().ok()?;
        Some(match self.endian {
            Endian::Little => u32::from_le_bytes(b),
            Endian::Big => u32::from_be_bytes(b),
        })
    }

    fn put_u16(&mut self, at: usize, v: u16) -> Option<()> {
        let bytes = match self.endian {
            Endian::Little => v.to_le_bytes(),
            Endian::Big => v.to_be_bytes(),
        };
        self.data.get_mut(at..at + 2)?.copy_from_slice(&bytes);
        Some(())
    }

    /// Start of an IFD's entries and their count, bounds-checked.
    fn ifd(&self, offset: usize) -> Option<(usize, usize)> {
        let count = usize::from(self.u16(offset)?);
        let start = offset + 2;
        (start + count * ENTRY <= self.data.len()).then_some((start, count))
    }

    /// Zeroes a directory: its entries and every value stored outside them.
    fn wipe_ifd(&mut self, offset: usize) -> Option<()> {
        let (start, count) = self.ifd(offset)?;
        for i in 0..count {
            let e = start + i * ENTRY;
            let kind = self.u16(e + 2)?;
            let n = usize::try_from(self.u32(e + 4)?).ok()?;
            let size = match kind {
                1 | 2 | 6 | 7 => 1,
                3 | 8 => 2,
                4 | 9 | 11 => 4,
                5 | 10 | 12 => 8,
                _ => 0,
            };
            let len = size * n;
            if len > 4 {
                let at = usize::try_from(self.u32(e + 8)?).ok()?;
                self.data.get_mut(at..at.checked_add(len)?)?.fill(0);
            }
        }
        self.data.get_mut(offset..start + count * ENTRY)?.fill(0);
        Some(())
    }
}

/// Returns the block to write into the converted photo, or `None` to write none.
pub fn sanitize(exif: &[u8], remove_location: bool) -> Option<Vec<u8>> {
    if exif.len() < 8 || exif.len() > MAX_EXIF {
        return None;
    }
    let mut data = exif.to_vec();
    let endian = match &data[..4] {
        [0x49, 0x49, 42, 0] => Endian::Little,
        [0x4d, 0x4d, 0, 42] => Endian::Big,
        _ => return None,
    };
    let mut tiff = Tiff { data: &mut data, endian };
    let ifd0 = usize::try_from(tiff.u32(4)?).ok()?;
    let (start, mut count) = tiff.ifd(ifd0)?;

    let mut i = 0;
    while i < count {
        let e = start + i * ENTRY;
        match tiff.u16(e)? {
            TAG_ORIENTATION => tiff.put_u16(e + 8, 1)?,
            TAG_GPS_IFD if remove_location => {
                let gps = usize::try_from(tiff.u32(e + 8)?).ok()?;
                tiff.wipe_ifd(gps)?;
                // Remove the pointer entry: shift the following entries up, then fix the
                // count and blank the freed slot. (The next-IFD offset that follows the
                // entries moves up with them.)
                let end = start + count * ENTRY + 4;
                tiff.data.copy_within(e + ENTRY..end, e);
                tiff.data.get_mut(end - ENTRY..end)?.fill(0);
                count -= 1;
                tiff.put_u16(ifd0, u16::try_from(count).ok()?)?;
                continue;
            }
            _ => {}
        }
        i += 1;
    }
    Some(data)
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    /// Little-endian EXIF: IFD0 with Orientation=6, DateTime, and a GPS pointer; the GPS
    /// directory holds a latitude (3 rationals stored outside the entry).
    fn sample() -> Vec<u8> {
        let mut b = b"II*\0\x08\0\0\0".to_vec();
        // IFD0 at 8: 3 entries
        b.extend(3u16.to_le_bytes());
        b.extend([0x12, 0x01, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0]); // Orientation = 6
        b.extend([0x32, 0x01, 2, 0, 20, 0, 0, 0, 62, 0, 0, 0]); // DateTime → offset 62
        b.extend([0x25, 0x88, 4, 0, 1, 0, 0, 0, 82, 0, 0, 0]); // GPS IFD → offset 82
        b.extend(0u32.to_le_bytes()); // next IFD
        assert_eq!(b.len(), 50);
        b.resize(62, 0);
        b.extend(b"2026:12:06 12:00:00\0"); // 62..82
        // GPS IFD at 82: 1 entry, GPSLatitude (rational ×3) at offset 100
        b.extend(1u16.to_le_bytes());
        b.extend([0x02, 0x00, 5, 0, 3, 0, 0, 0, 100, 0, 0, 0]);
        b.extend(0u32.to_le_bytes());
        b.resize(100, 0);
        for v in [55u32, 1, 45, 1, 3, 1] {
            b.extend(v.to_le_bytes()); // 55° 45' 3"
        }
        b
    }

    fn le16(b: &[u8], at: usize) -> u16 {
        u16::from_le_bytes([b[at], b[at + 1]])
    }

    #[test]
    fn resets_orientation_and_keeps_the_rest() {
        let out = sanitize(&sample(), false).unwrap();
        assert_eq!(le16(&out, 10 + 8), 1, "orientation reset");
        assert_eq!(le16(&out, 8), 3, "all entries kept");
        assert_eq!(&out[62..81], b"2026:12:06 12:00:00");
        assert_eq!(&out[100..104], &55u32.to_le_bytes(), "location kept when asked");
    }

    #[test]
    fn removes_location_completely() {
        let out = sanitize(&sample(), true).unwrap();
        assert_eq!(le16(&out, 8), 2, "GPS pointer removed from IFD0");
        let tags: Vec<u16> = (0..2).map(|i| le16(&out, 10 + i * ENTRY)).collect();
        assert_eq!(tags, [TAG_ORIENTATION, 0x0132]);
        assert!(out[82..124].iter().all(|&b| b == 0), "GPS directory and coordinates zeroed");
        assert_eq!(&out[62..81], b"2026:12:06 12:00:00", "date kept");
    }

    #[test]
    fn drops_malformed_blocks() {
        assert!(sanitize(b"not exif at all", true).is_none());
        let mut truncated = sample();
        truncated.truncate(30);
        assert!(sanitize(&truncated, true).is_none());
        let mut bad_gps = sample();
        bad_gps[10 + 2 * ENTRY + 8] = 0xF0; // GPS pointer far outside the block
        assert!(sanitize(&bad_gps, true).is_none());
        assert!(sanitize(&vec![0u8; MAX_EXIF + 1], true).is_none());
    }
}
