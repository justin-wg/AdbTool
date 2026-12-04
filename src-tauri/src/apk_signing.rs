use crate::adb::{self, Target};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeSet, path::Path, time::Duration};

#[derive(Default, Serialize)]
pub struct DeviceCheck {
    summary: String,
    installed_fingerprints: BTreeSet<String>,
    apk_fingerprints: BTreeSet<String>,
    warning: Option<String>,
}

#[derive(Deserialize)]
struct Signers {
    current: BTreeSet<String>,
    history: BTreeSet<String>,
}

#[derive(Deserialize)]
struct Report {
    installed: bool,
    system: bool,
    old: Signers,
    incoming: Signers,
}

impl Report {
    fn compare(self) -> DeviceCheck {
        let existence = if self.installed {
            "当前用户已安装同包名应用"
        } else {
            "设备上仍有同包名应用记录"
        };
        let same = self.old.current == self.incoming.current;
        let related = self.old.current.len() == 1
            && self.incoming.current.len() == 1
            && (!self.old.current.is_disjoint(&self.incoming.history)
                || !self.incoming.current.is_disjoint(&self.old.history));
        let (status, warning) = if same {
            ("签名指纹一致", None)
        } else if related {
            (
                "当前指纹不同，存在签名轮换记录",
                Some("能否覆盖安装由 Android 根据签名轮换授权判断。"),
            )
        } else if self.system {
            ("签名指纹不一致", Some("这是系统应用，请使用原发布方签名的 APK。停用或仅卸载当前用户的应用通常无法解决签名冲突。"))
        } else {
            ("签名指纹不一致", Some("通常需要先卸载原应用才能安装此 APK。卸载可能清除应用数据，请先备份；也可以改用与原应用签名一致的 APK。"))
        };
        DeviceCheck {
            summary: format!("{existence} · {status}"),
            installed_fingerprints: self.old.current,
            apk_fingerprints: self.incoming.current,
            warning: warning.map(str::to_owned),
        }
    }
}

fn listed(output: &str, package: &str) -> Result<bool, String> {
    let mut found = false;
    for line in output
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
    {
        let item = line
            .strip_prefix("package:")
            .ok_or_else(|| output.trim().to_owned())?;
        found |= item == package;
    }
    Ok(found)
}

async fn has_package(
    target: &Target,
    package: &str,
    user: u32,
    include_retained: bool,
) -> Result<bool, String> {
    let flags = if include_retained { "-u" } else { "" };
    let cmd = format!(
        "pm list packages {flags} --user {user} {}",
        adb::shell_quote(package)
    );
    listed(&adb::shell(target, false, &cmd).await?.checked()?, package)
}

async fn read_report(
    target: &Target,
    package: &str,
    path: &Path,
    user: u32,
) -> Result<Report, String> {
    const PREFIX: &str = "/data/local/tmp/adbtool-signing.";
    let dir = adb::shell(
        target,
        false,
        &format!("umask 077; mktemp -d {PREFIX}XXXXXXXX"),
    )
    .await?
    .checked()?;
    let dir = adb::generated_temp_path(&dir, PREFIX)?;
    let remote = format!("{dir}/candidate.apk");
    let result = async {
        let mut push = adb::command(Some(target))?;
        push.arg("push").arg(path).arg(&remote);
        adb::output(push, Duration::from_secs(300))
            .await?
            .checked()?;
        let output = adb::app_helper(
            target,
            false,
            "ApkSignatures",
            &[&user.to_string(), package, &remote],
        )
        .await?;
        serde_json::from_str(output.trim()).map_err(|e| format!("签名信息解析失败 · {e}"))
    }
    .await;
    let _ = adb::shell(
        target,
        false,
        &format!(
            "rm -f -- {}; rmdir -- {}",
            adb::shell_quote(&remote),
            adb::shell_quote(dir)
        ),
    )
    .await;
    result
}

pub async fn check(target: &Target, package: &str, path: &Path) -> DeviceCheck {
    let mut summary = "未能确认设备上是否已有同包名应用";
    let result = async {
        let user = adb::current_android_user(target).await?;
        if has_package(target, package, user, false).await? {
            summary = "当前用户已安装同包名应用";
        } else if has_package(target, package, user, true).await? {
            summary = "设备上仍有同包名应用记录";
        } else {
            return Ok(DeviceCheck {
                summary: format!("Android 用户 {user} 未查到同包名应用记录"),
                ..Default::default()
            });
        }
        read_report(target, package, path, user)
            .await
            .map(Report::compare)
    }
    .await;
    result.unwrap_or_else(|reason: String| DeviceCheck {
        summary: summary.into(),
        warning: Some(format!("签名未能核对，将由 Android 在安装时校验。{reason}")),
        ..Default::default()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn signers(current: &[&str], history: &[&str]) -> Signers {
        Signers {
            current: current.iter().map(ToString::to_string).collect(),
            history: history.iter().map(ToString::to_string).collect(),
        }
    }

    #[test]
    fn distinguishes_equal_sets_rotation_partial_overlap_and_conflict() {
        let compare = |old, incoming, system| {
            Report {
                installed: true,
                old,
                incoming,
                system,
            }
            .compare()
        };
        assert!(
            compare(signers(&["a", "b"], &[]), signers(&["b", "a"], &[]), false)
                .warning
                .is_none()
        );
        let rotated = compare(signers(&["a"], &["a"]), signers(&["b"], &["a", "b"]), false);
        assert!(rotated.summary.contains("轮换"));
        assert!(
            compare(signers(&["a", "b"], &[]), signers(&["a"], &["a"]), false)
                .warning
                .unwrap()
                .contains("先卸载")
        );
        assert!(compare(signers(&["a"], &[]), signers(&["b"], &[]), true)
            .warning
            .unwrap()
            .contains("系统应用"));
    }

    #[test]
    fn package_filter_requires_an_exact_successful_result() {
        assert!(listed(
            "package:com.example.test\r\npackage:com.example",
            "com.example"
        )
        .unwrap());
        assert!(!listed("package:com.example.test", "com.example").unwrap());
        assert!(!listed("", "com.example").unwrap());
        assert!(listed("Error: package manager unavailable", "com.example").is_err());
    }
}
