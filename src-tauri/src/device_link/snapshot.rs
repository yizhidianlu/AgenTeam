use super::*;
use crate::workspace_files::path_safety::{
    inspect_share_source_entry, open_share_source_regular_file, validate_share_source_root,
    ShareSourceClassification, ShareSourceRoot,
};
use std::fs::{File, OpenOptions};
use std::io::{Seek, SeekFrom};

#[derive(Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize, Debug)]
pub(super) struct Source {
    pub(super) canonical_path: std::path::PathBuf,
    pub(super) volume_serial: u64,
    file_id: [u8; 16],
}
#[cfg(windows)]
pub(super) fn identity(f: &File) -> Res<Source> {
    use std::os::windows::{ffi::OsStringExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{
        FileIdInfo, GetFileInformationByHandleEx, GetFinalPathNameByHandleW, FILE_ID_INFO,
    };
    if crate::utils::windows_fs::share_tag(f).map_err(|_| "SOURCE_CHANGED")? != 0 {
        return Err("SOURCE_CHANGED");
    }
    let mut info = std::mem::MaybeUninit::<FILE_ID_INFO>::uninit();
    let mut path = vec![0u16; 32768];
    // SAFETY: both API calls borrow the live file handle, with writable buffers
    // of the exact declared sizes. File ID is read only on successful completion.
    let (info, n) = unsafe {
        if GetFileInformationByHandleEx(
            f.as_raw_handle(),
            FileIdInfo,
            info.as_mut_ptr().cast(),
            std::mem::size_of::<FILE_ID_INFO>() as u32,
        ) == 0
        {
            return Err("SOURCE_CHANGED");
        }
        (
            info.assume_init(),
            GetFinalPathNameByHandleW(f.as_raw_handle(), path.as_mut_ptr(), path.len() as u32, 0)
                as usize,
        )
    };
    if n == 0 || n >= path.len() || info.FileId.Identifier == [0; 16] {
        return Err("SOURCE_CHANGED");
    }
    Ok(Source {
        canonical_path: std::ffi::OsString::from_wide(&path[..n]).into(),
        volume_serial: info.VolumeSerialNumber,
        file_id: info.FileId.Identifier,
    })
}
#[cfg(unix)]
pub(super) fn identity(f: &File) -> Res<Source> {
    use std::os::unix::fs::MetadataExt;
    let m = f.metadata().map_err(|_| "SOURCE_CHANGED")?;
    Ok(Source {
        canonical_path: Default::default(),
        volume_serial: m.dev(),
        file_id: u128::from(m.ino()).to_be_bytes(),
    })
}
fn root_id(root: &ShareSourceRoot) -> Res<Source> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
        };
        options.custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW);
    }
    let dir = options.open(root.path()).map_err(|_| "SOURCE_CHANGED")?;
    let mut id = identity(&dir)?;
    if id.canonical_path.as_os_str().is_empty() {
        id.canonical_path = root.path().into()
    }
    Ok(id)
}
pub(super) struct CheckedRoot {
    cap: ShareSourceRoot,
    pub(super) id: Source,
}
impl CheckedRoot {
    pub(super) fn open(path: &Path) -> Res<Self> {
        let cap = validate_share_source_root(path).map_err(|_| "PRIVATE_ROOT")?;
        let id = root_id(&cap)?;
        Ok(Self { cap, id })
    }
    pub(super) fn verify(&self) -> Res<()> {
        let fresh = Self::open(self.cap.path()).map_err(|_| "SOURCE_CHANGED")?;
        if fresh.id != self.id {
            return Err("SOURCE_CHANGED");
        }
        Ok(())
    }
    pub(super) fn reason(&self, rel: &Path) -> String {
        format!("{:?}", inspect_share_source_entry(&self.cap, rel))
    }
    pub(super) fn file(&self, rel: &Path) -> Res<File> {
        if !matches!(
            inspect_share_source_entry(&self.cap, rel),
            ShareSourceClassification::AllowedRegularFile
        ) {
            return Err("ALL_EXCLUDED");
        }
        open_share_source_regular_file(&self.cap, rel).map_err(|_| "SOURCE_CHANGED")
    }
    pub(super) fn copy_checked(
        &self,
        rel: &Path,
        mut target: impl Write,
        mut check: impl FnMut() -> Res<()>,
    ) -> Res<String> {
        self.verify()?;
        let mut src = self.file(rel)?;
        let before = identity(&src)?;
        let meta = src.metadata().map_err(|_| "SOURCE_CHANGED")?;
        if before.volume_serial != self.id.volume_serial {
            return Err("SOURCE_CHANGED");
        }
        if meta.len() > 1 << 30 {
            return Err("LIMIT");
        }
        let mut digest = Sha256::new();
        let mut block = Zeroizing::new(vec![0u8; BLOCK]);
        let mut left = meta.len();
        while left > 0 {
            check()?;
            let n = left.min(BLOCK as u64) as usize;
            src.read_exact(&mut block[..n])
                .map_err(|_| "SOURCE_CHANGED")?;
            digest.update(&block[..n]);
            target.write_all(&block[..n]).map_err(|_| "IO")?;
            left -= n as u64;
        }
        let digest = digest.finalize();
        src.seek(SeekFrom::Start(0)).map_err(|_| "SOURCE_CHANGED")?;
        let mut verify = Sha256::new();
        let read = std::io::copy(&mut (&mut src).take(meta.len() + 1), &mut verify)
            .map_err(|_| "SOURCE_CHANGED")?;
        let after = src.metadata().map_err(|_| "SOURCE_CHANGED")?;
        if read != meta.len()
            || verify.finalize() != digest
            || meta.modified().map_err(|_| "SOURCE_CHANGED")?
                != after.modified().map_err(|_| "SOURCE_CHANGED")?
            || identity(&self.file(rel).map_err(|_| "SOURCE_CHANGED")?)? != before
        {
            return Err("SOURCE_CHANGED");
        }
        self.verify()?;
        Ok(format!("{digest:x}"))
    }
}
#[cfg(windows)]
#[test]
fn offline_and_junction() {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        SetFileAttributesW, FILE_ATTRIBUTE_NORMAL, FILE_ATTRIBUTE_OFFLINE,
    };
    let d = tempfile::tempdir_in(dirs::home_dir().unwrap()).unwrap();
    let target = tempfile::tempdir().unwrap();
    let root = CheckedRoot::open(d.path()).unwrap();
    let link = d.path().join("link");
    junction::create(target.path(), &link).unwrap();
    let rejected = CheckedRoot::open(&link).is_err();
    junction::delete(&link).unwrap();
    assert!(rejected);
    let p = d.path().join("offline.txt");
    std::fs::write(&p, b"local test file").unwrap();
    let path: Vec<u16> = p.as_os_str().encode_wide().chain(Some(0)).collect();
    // SAFETY: path is NUL-terminated, valid for both calls and owned by the test.
    unsafe {
        assert_ne!(SetFileAttributesW(path.as_ptr(), FILE_ATTRIBUTE_OFFLINE), 0);
        let denied = root.file(Path::new("offline.txt")).is_err();
        assert_ne!(SetFileAttributesW(path.as_ptr(), FILE_ATTRIBUTE_NORMAL), 0);
        assert!(denied);
    }
}
#[test]
fn mutation_during_copy() {
    let d = tempfile::tempdir_in(dirs::home_dir().unwrap()).unwrap();
    let file = d.path().join("changing.txt");
    std::fs::write(&file, vec![1; BLOCK + 1]).unwrap();
    let root = CheckedRoot::open(d.path()).unwrap();
    let mut blocks = 0;
    let result = root.copy_checked(Path::new("changing.txt"), std::io::sink(), || {
        blocks += 1;
        if blocks == 2 {
            std::fs::write(&file, b"modified").map_err(|_| "SOURCE_CHANGED")?;
        }
        Ok(())
    });
    assert_eq!(blocks, 2);
    assert_eq!(result, Err("SOURCE_CHANGED"));
}
#[test]
fn replacement() {
    let d = tempfile::tempdir_in(dirs::home_dir().unwrap()).unwrap();
    let dir = d.path().join("root");
    std::fs::create_dir(&dir).unwrap();
    let root = CheckedRoot::open(&dir).unwrap();
    std::fs::rename(&dir, d.path().join("old")).unwrap();
    std::fs::create_dir(&dir).unwrap();
    assert_eq!(root.verify(), Err("SOURCE_CHANGED"));
}

impl Source {
    pub(super) fn verify(&self) -> Res<()> {
        if CheckedRoot::open(&self.canonical_path)
            .map_err(|_| "SOURCE_CHANGED")?
            .id
            == *self
        {
            Ok(())
        } else {
            Err("SOURCE_CHANGED")
        }
    }
}
