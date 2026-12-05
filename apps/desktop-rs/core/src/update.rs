//! The app updating itself (desktop.md §6): the newest Cotta release with the app attached is downloaded in the
//! background, checked, and staged beside the installed bundle; "Restart to update" swaps the two bundles atomically,
//! starts the new one, and keeps it only if it says it is ready within 15 seconds; otherwise the old one is swapped
//! back. A new bundle is trusted only when it is signed with the same certificate as this one (whose key is only in
//! CI) and matches the release's sha256.
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::StreamExt;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;
use tokio::sync::watch;

use crate::state::compare_versions;

const REPOSITORY: &str = "imleon/cotta";
/// The app as a release asset: the signed bundle, zipped (`ditto -c -k --keepParent`).
pub const ASSET: &str = "Cotta-darwin-arm64.app.zip";
const FIRST_CHECK: Duration = Duration::from_secs(30);
const CHECK_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);
const READY_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum UpdateState {
    Idle,
    Downloading {
        version: String,
    },
    /// Checked and staged: a restart installs it.
    Ready {
        version: String,
    },
    Installing {
        version: String,
    },
    Failed {
        message: String,
    },
}

pub struct Updater {
    current: String,
    bundle: Option<PathBuf>,
    downloads: PathBuf,
    http: reqwest::Client,
    staged: Mutex<Option<(String, PathBuf)>>,
    pub state: watch::Sender<UpdateState>,
}

#[derive(Deserialize)]
struct Release {
    tag_name: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    assets: Vec<Asset>,
}

#[derive(Deserialize)]
struct Asset {
    name: String,
    browser_download_url: String,
}

/// The newest release newer than `current` with the app attached: its version, the app's URL and its sha256's URL.
fn newest(releases: &[Release], current: &str) -> Option<(String, String, String)> {
    releases
        .iter()
        .filter(|r| !r.draft)
        .filter_map(|r| {
            let version = r.tag_name.strip_prefix('v')?;
            let app = r.assets.iter().find(|a| a.name == ASSET)?;
            let sum = r.assets.iter().find(|a| a.name == format!("{ASSET}.sha256"))?;
            Some((
                version.to_owned(),
                app.browser_download_url.clone(),
                sum.browser_download_url.clone(),
            ))
        })
        .filter(|(v, _, _)| compare_versions(v, current).is_gt())
        .max_by(|a, b| compare_versions(&a.0, &b.0))
}

impl Updater {
    /// None when this copy can't update itself: a development build, or not running from a bundle.
    pub fn new(data_dir: &Path) -> Option<Arc<Updater>> {
        if crate::paths::development() {
            return None;
        }
        let bundle = crate::paths::bundle()?;
        Some(Arc::new(Updater {
            current: crate::paths::app_version().to_owned(),
            bundle: Some(bundle),
            downloads: data_dir.join("updates"),
            http: reqwest::Client::builder().user_agent("Cotta-desktop").build().expect("http client"),
            staged: Mutex::new(None),
            state: watch::channel(UpdateState::Idle).0,
        }))
    }

    /// Checks soon after launch, then every few hours.
    pub fn start(self: &Arc<Self>, runtime: &tokio::runtime::Handle) {
        let updater = self.clone();
        runtime.spawn(async move {
            tokio::time::sleep(FIRST_CHECK).await;
            loop {
                let busy = matches!(*updater.state.borrow(), UpdateState::Ready { .. } | UpdateState::Installing { .. });
                if !busy && let Err(message) = updater.check().await {
                    eprintln!("Cotta update: {message}");
                    updater.state.send_replace(UpdateState::Failed { message });
                }
                tokio::time::sleep(CHECK_INTERVAL).await;
            }
        });
    }

    fn staging(&self, version: &str) -> Option<PathBuf> {
        let bundle = self.bundle.as_ref()?;
        let name = bundle.file_name()?.to_string_lossy().into_owned();
        Some(bundle.with_file_name(format!(".{name}.update-{version}")))
    }

    async fn check(&self) -> Result<(), String> {
        let releases: Vec<Release> = self
            .http
            .get(format!("https://api.github.com/repos/{REPOSITORY}/releases?per_page=20"))
            .header("Accept", "application/vnd.github+json")
            .timeout(Duration::from_secs(15))
            .send()
            .await
            .and_then(|r| r.error_for_status())
            .map_err(|e| format!("could not look for updates: {e}"))?
            .json()
            .await
            .map_err(|e| format!("could not read the releases: {e}"))?;
        let Some((version, app_url, sum_url)) = newest(&releases, &self.current) else {
            self.state.send_replace(UpdateState::Idle);
            return Ok(());
        };
        let bundle = self.bundle.clone().ok_or("not running from a bundle")?;
        let dir = bundle.parent().ok_or("no folder")?;
        if !writable(dir) {
            return Err(format!(
                "Cotta {version} is out, but Cotta can't update itself in {}. Move Cotta to a folder you can write to.",
                dir.display()
            ));
        }
        self.state.send_replace(UpdateState::Downloading { version: version.clone() });
        let expected = self
            .http
            .get(&sum_url)
            .timeout(Duration::from_secs(30))
            .send()
            .await
            .and_then(|r| r.error_for_status())
            .map_err(|e| format!("could not download the update's checksum: {e}"))?
            .text()
            .await
            .map_err(|e| e.to_string())?;
        let expected = expected.split_whitespace().next().unwrap_or_default().to_ascii_lowercase();
        std::fs::create_dir_all(&self.downloads).map_err(|e| e.to_string())?;
        let zip = self.downloads.join(format!("Cotta-{version}.app.zip"));
        let actual = self.download(&app_url, &zip).await?;
        if actual != expected {
            let _ = std::fs::remove_file(&zip);
            return Err(format!("the download of Cotta {version} doesn't match its checksum"));
        }
        let staging = self.staging(&version).ok_or("no staging folder")?;
        let _ = std::fs::remove_dir_all(&staging);
        std::fs::create_dir_all(&staging).map_err(|e| e.to_string())?;
        let unzip = tokio::process::Command::new("/usr/bin/ditto")
            .args(["-x", "-k"])
            .arg(&zip)
            .arg(&staging)
            .output()
            .await
            .map_err(|e| e.to_string())?;
        let _ = std::fs::remove_file(&zip);
        let staged = staging.join(bundle.file_name().ok_or("no bundle name")?);
        if !unzip.status.success() || !staged.exists() {
            let _ = std::fs::remove_dir_all(&staging);
            return Err(format!("could not unpack Cotta {version}"));
        }
        if let Err(message) = verify(&bundle, &staged, &version).await {
            let _ = std::fs::remove_dir_all(&staging);
            return Err(message);
        }
        *self.staged.lock().unwrap() = Some((version.clone(), staged));
        self.state.send_replace(UpdateState::Ready { version });
        Ok(())
    }

    /// Downloads `url` to `file`; the sha256 (hex) of what was written.
    async fn download(&self, url: &str, file: &Path) -> Result<String, String> {
        let response = self
            .http
            .get(url)
            .timeout(Duration::from_secs(15 * 60))
            .send()
            .await
            .and_then(|r| r.error_for_status())
            .map_err(|e| format!("could not download the update: {e}"))?;
        let mut out = tokio::fs::File::create(file).await.map_err(|e| e.to_string())?;
        let mut hash = Sha256::new();
        let mut body = response.bytes_stream();
        while let Some(chunk) = body.next().await {
            let chunk = chunk.map_err(|e| format!("the download stopped: {e}"))?;
            hash.update(&chunk);
            out.write_all(&chunk).await.map_err(|e| e.to_string())?;
        }
        out.flush().await.map_err(|e| e.to_string())?;
        Ok(hash.finalize().iter().map(|b| format!("{b:02x}")).collect())
    }

    /// Swaps in the staged version and starts it. Returns once it is up (the caller quits) or, when it isn't, after
    /// the old bundle is back in place.
    pub async fn install(&self) -> Result<(), String> {
        let (version, staged) = self.staged.lock().unwrap().clone().ok_or("no update is ready")?;
        let bundle = self.bundle.clone().ok_or("not running from a bundle")?;
        self.state.send_replace(UpdateState::Installing { version: version.clone() });
        let executable = std::env::current_exe()
            .ok()
            .and_then(|e| e.file_name().map(PathBuf::from))
            .unwrap_or_else(|| PathBuf::from("cotta"));
        let result = swap_and_start(&bundle, &staged, &self.downloads, &executable).await;
        if let Some(staging) = staged.parent() {
            let _ = std::fs::remove_dir_all(staging);
        }
        *self.staged.lock().unwrap() = None;
        if let Err(message) = &result {
            self.state.send_replace(UpdateState::Failed {
                message: format!("Cotta {version} didn't start ({message}); this version stays."),
            });
        }
        result
    }
}

/// Swaps `staged` into `bundle` and starts `executable` from it; if it doesn't say it is ready in time (Rune's
/// readiness protocol: `<bundle id>.<pid>` in `RUNE_READY_DIR`), swaps the old version back.
async fn swap_and_start(bundle: &Path, staged: &Path, work: &Path, executable: &Path) -> Result<(), String> {
    // The new app writes `<bundle id>.<pid>` here once its first window is up.
    let ready = work.join(format!("ready-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&ready).map_err(|e| e.to_string())?;
    swap(staged, bundle)?;
    // From here `staged` holds this version: swapped back if the new one doesn't come up.
    let executable = bundle.join("Contents/MacOS").join(executable);
    let started = std::process::Command::new(&executable)
        .env("RUNE_READY_DIR", &ready)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn();
    let mut child = match started {
        Ok(child) => child,
        Err(error) => {
            let _ = std::fs::remove_dir_all(&ready);
            swap(staged, bundle)?;
            return Err(error.to_string());
        }
    };
    let receipt = ready.join(format!("{}.{}", crate::paths::BUNDLE_ID, child.id()));
    let deadline = tokio::time::Instant::now() + READY_TIMEOUT;
    while tokio::time::Instant::now() < deadline {
        if receipt.exists() {
            let _ = std::fs::remove_dir_all(&ready);
            return Ok(());
        }
        if let Ok(Some(_)) = child.try_wait() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    let _ = child.kill();
    let _ = child.wait();
    let _ = std::fs::remove_dir_all(&ready);
    swap(staged, bundle)?;
    Err("it wasn't ready in time".to_owned())
}

fn writable(dir: &Path) -> bool {
    let probe = dir.join(format!(".cotta-write-{}", std::process::id()));
    let ok = std::fs::write(&probe, b"").is_ok();
    let _ = std::fs::remove_file(probe);
    ok
}

/// Exchanges two paths atomically (`renamex_np` with `RENAME_SWAP`): both stay complete whatever happens.
fn swap(a: &Path, b: &Path) -> Result<(), String> {
    use std::os::unix::ffi::OsStrExt;
    let a = std::ffi::CString::new(a.as_os_str().as_bytes()).map_err(|e| e.to_string())?;
    let b = std::ffi::CString::new(b.as_os_str().as_bytes()).map_err(|e| e.to_string())?;
    // SAFETY: both are valid NUL-terminated paths for the duration of the call.
    let result = unsafe { libc::renamex_np(a.as_ptr(), b.as_ptr(), libc::RENAME_SWAP) };
    if result == 0 {
        Ok(())
    } else {
        Err(format!("could not swap the app: {}", std::io::Error::last_os_error()))
    }
}

/// A staged bundle is installed only if it is Cotta, the version expected, intact, and signed with the same
/// certificate as the running app.
async fn verify(running: &Path, staged: &Path, version: &str) -> Result<(), String> {
    let plist = |key: &str| {
        let path = staged.join("Contents/Info.plist");
        let key = key.to_owned();
        async move {
            let output = tokio::process::Command::new("/usr/libexec/PlistBuddy")
                .args(["-c", &format!("Print :{key}")])
                .arg(path)
                .output()
                .await
                .ok()?;
            output
                .status
                .success()
                .then(|| String::from_utf8_lossy(&output.stdout).trim().to_owned())
        }
    };
    if plist("CFBundleIdentifier").await.as_deref() != Some(crate::paths::BUNDLE_ID) {
        return Err("the update isn't Cotta".to_owned());
    }
    if plist("CFBundleShortVersionString").await.as_deref() != Some(version) {
        return Err(format!("the update doesn't say it is Cotta {version}"));
    }
    let check = tokio::process::Command::new("/usr/bin/codesign")
        .args(["--verify", "--deep", "--strict"])
        .arg(staged)
        .output()
        .await
        .map_err(|e| e.to_string())?;
    if !check.status.success() {
        return Err(format!(
            "the update's signature doesn't hold: {}",
            String::from_utf8_lossy(&check.stderr).trim()
        ));
    }
    let ours = leaf_certificate(running)
        .await
        .ok_or("this copy of Cotta isn't signed, so it can't check an update")?;
    let theirs = leaf_certificate(staged).await.ok_or("the update isn't signed")?;
    if ours != theirs {
        return Err("the update is signed by someone else".to_owned());
    }
    Ok(())
}

/// The DER of the certificate a bundle is signed with.
async fn leaf_certificate(bundle: &Path) -> Option<Vec<u8>> {
    let dir = std::env::temp_dir().join(format!("cotta-cert-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&dir).ok()?;
    let prefix = dir.join("cert");
    let output = tokio::process::Command::new("/usr/bin/codesign")
        .arg("-d")
        .arg(format!("--extract-certificates={}", prefix.display()))
        .arg(bundle)
        .output()
        .await
        .ok();
    let leaf = std::fs::read(dir.join("cert0")).ok();
    let _ = std::fs::remove_dir_all(&dir);
    output.filter(|o| o.status.success()).and(leaf)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn release(tag: &str, assets: &[&str]) -> Release {
        Release {
            tag_name: tag.to_owned(),
            draft: false,
            assets: assets
                .iter()
                .map(|name| Asset {
                    name: (*name).to_owned(),
                    browser_download_url: format!("https://example/{tag}/{name}"),
                })
                .collect(),
        }
    }

    #[test]
    fn picks_the_newest_release_with_the_app() {
        let sum = format!("{ASSET}.sha256");
        let releases = vec![
            // The daemon builds are published first; the app comes later.
            release("v0.2.0-alpha.24", &["cotta-linux-x64.tar.gz"]),
            release("v0.2.0-alpha.23", &[ASSET, &sum]),
            release("v0.2.0-alpha.22", &[ASSET, &sum]),
            release("v0.2.0-alpha.21", &[ASSET]),
        ];
        let (version, app, _) = newest(&releases, "0.2.0-alpha.21").unwrap();
        assert_eq!(version, "0.2.0-alpha.23");
        assert!(app.ends_with(ASSET));
        assert!(newest(&releases, "0.2.0-alpha.23").is_none());
    }

    /// A bundle whose executable is a script: one that says it is ready, or one that fails to start.
    fn fake_bundle(dir: &Path, name: &str, ready: bool) -> PathBuf {
        let bundle = dir.join(name).join("Cotta.app");
        std::fs::create_dir_all(bundle.join("Contents/MacOS")).unwrap();
        let script = if ready {
            format!("#!/bin/sh\ntouch \"$RUNE_READY_DIR/{}.$$\"\nsleep 3\n", crate::paths::BUNDLE_ID)
        } else {
            "#!/bin/sh\nexit 1\n".to_owned()
        };
        let exe = bundle.join("Contents/MacOS/cotta");
        std::fs::write(&exe, script).unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::write(bundle.join("which"), name).unwrap();
        bundle
    }

    #[tokio::test]
    async fn keeps_a_new_version_that_starts_and_rolls_back_one_that_doesnt() {
        let dir = std::env::temp_dir().join(format!("cotta-update-{}", uuid::Uuid::new_v4()));
        let installed = fake_bundle(&dir, "installed", true);
        let good = fake_bundle(&dir, "good", true);
        swap_and_start(&installed, &good, &dir, Path::new("cotta")).await.unwrap();
        assert_eq!(std::fs::read_to_string(installed.join("which")).unwrap(), "good");

        let bad = fake_bundle(&dir, "bad", false);
        let error = swap_and_start(&installed, &bad, &dir, Path::new("cotta")).await.unwrap_err();
        assert!(error.contains("ready"), "{error}");
        assert_eq!(std::fs::read_to_string(installed.join("which")).unwrap(), "good");
        assert_eq!(std::fs::read_to_string(bad.join("which")).unwrap(), "bad");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn swaps_two_folders() {
        let dir = std::env::temp_dir().join(format!("cotta-swap-{}", uuid::Uuid::new_v4()));
        let (a, b) = (dir.join("a.app"), dir.join("b.app"));
        std::fs::create_dir_all(&a).unwrap();
        std::fs::create_dir_all(&b).unwrap();
        std::fs::write(a.join("v"), "new").unwrap();
        std::fs::write(b.join("v"), "old").unwrap();
        swap(&a, &b).unwrap();
        assert_eq!(std::fs::read_to_string(b.join("v")).unwrap(), "new");
        assert_eq!(std::fs::read_to_string(a.join("v")).unwrap(), "old");
        let _ = std::fs::remove_dir_all(dir);
    }
}
