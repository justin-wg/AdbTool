use crate::adb::{self, Target};
use serde::Serialize;

#[derive(Serialize)]
pub struct InstalledVersion {
    version_name: Option<String>,
    version_code: Option<String>,
}

fn listed(output: &str, package: &str) -> Result<bool, String> {
    let mut found = false;
    for row in output.lines().map(str::trim).filter(|s| !s.is_empty()) {
        let name = row
            .strip_prefix("package:")
            .ok_or_else(|| output.trim().to_owned())?;
        found |= name == package;
    }
    Ok(found)
}

fn package_version(dump: &str, package: &str) -> Option<InstalledVersion> {
    let mut installed_for_user = None;
    let mut version = InstalledVersion {
        version_name: None,
        version_code: None,
    };
    let header = format!("Package [{package}]");
    let mut section = false;
    let mut matched = false;
    for line in dump.lines() {
        let text = line.trim();
        if text == "Packages:" {
            section = true;
            continue;
        }
        if !line.starts_with(char::is_whitespace) && !text.is_empty() {
            section = false;
        }
        if !section {
            continue;
        }
        if text.starts_with("Package [") {
            matched = text.starts_with(&header);
        }
        if matched {
            if text.starts_with("User ") {
                for field in text.split_whitespace() {
                    match field {
                        "installed=true" => installed_for_user = Some(true),
                        "installed=false" => {
                            installed_for_user.get_or_insert(false);
                        }
                        _ => {}
                    }
                }
            }
            if let Some(name) = text
                .strip_prefix("versionName=")
                .filter(|n| !n.is_empty() && *n != "null")
            {
                version.version_name = Some(name.to_owned());
            }
            if let Some(code) = text
                .strip_prefix("versionCode=")
                .and_then(|s| s.split_whitespace().next())
            {
                version.version_code = Some(code.to_owned());
            }
        }
    }
    // Android can keep the package record after all users uninstall while retaining data.
    (installed_for_user != Some(false)).then_some(version)
}

pub async fn installed_version(
    target: &Target,
    package: &str,
) -> Result<Option<InstalledVersion>, String> {
    let user = adb::current_android_user(target).await?;
    let quoted = adb::shell_quote(package);
    let entries = adb::shell(
        target,
        false,
        &format!("pm list packages -u --user {user} {quoted}"),
    )
    .await?
    .checked()?;
    if !listed(&entries, package)? {
        return Ok(None);
    }
    let dump = adb::shell(target, false, &format!("dumpsys package {quoted}"))
        .await
        .and_then(adb::Output::checked);
    Ok(package_version(dump.as_deref().unwrap_or(""), package))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn retained_data_is_not_an_installed_app() {
        let dump = "Packages:\n  Package [dev.example] (123):\n    User 0: installed=false";
        assert!(package_version(dump, "dev.example").is_none());
        assert!(package_version(
            &format!("{dump}\n    User 10: installed=true"),
            "dev.example"
        )
        .is_some());
    }

    #[test]
    fn exact_package_match_and_current_version() {
        assert!(!listed("package:dev.example.beta", "dev.example").unwrap());
        assert!(listed("Error: user is not available", "dev.example").is_err());
        assert!(listed(
            "package:dev.example\r\npackage:dev.example.beta",
            "dev.example"
        )
        .unwrap());
        let v = package_version("Packages:\n  Package [dev.example] (123):\n    versionCode=421 minSdk=24\n    versionName=2.0 beta\nHidden system packages:\n  Package [dev.example] (234):\n    versionCode=1", "dev.example").unwrap();
        assert_eq!(v.version_name.as_deref(), Some("2.0 beta"));
        assert_eq!(v.version_code.as_deref(), Some("421"));
    }
}
