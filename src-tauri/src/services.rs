use crate::adb::{self, shell_quote, Target};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
enum State {
    Foreground,
    Background,
    Pending,
    Stopped,
    Unknown,
}

#[derive(Default)]
struct Runtime {
    process: bool,
    foreground: bool,
    started: bool,
}

#[derive(Serialize)]
struct Service {
    component: String,
    label: String,
    declares_foreground: bool,
    state: State,
    start_requested: bool,
    restriction: String,
}

impl Service {
    fn update(&mut self, runtime: &Runtime) {
        self.start_requested = runtime.started;
        self.state = match (runtime.process, runtime.foreground) {
            (true, true) => State::Foreground,
            (true, false) => State::Background,
            (false, _) => State::Pending,
        };
    }
}

#[derive(Serialize)]
struct Binder {
    name: String,
    interface: String,
}

#[derive(Serialize)]
pub struct ServiceScan {
    user_id: u32,
    apps: Vec<Service>,
    binders: Vec<Binder>,
    apps_error: Option<String>,
    runtime_error: Option<String>,
    binder_error: Option<String>,
}

fn normalize_component(component: &str) -> Option<String> {
    let (package, class) = component.split_once('/')?;
    if (package != "android" && adb::validate_package(package).is_err())
        || class.is_empty()
        || class.len() > 512
        || !class
            .chars()
            .all(|ch| ch.is_alphanumeric() || matches!(ch, '.' | '_' | '$'))
    {
        return None;
    }
    if class.starts_with('.') {
        Some(format!("{package}/{package}{class}"))
    } else {
        Some(component.to_owned())
    }
}

fn parse_runtime(text: &str, user_id: u32) -> Result<HashMap<String, Runtime>, String> {
    if !text.contains("ACTIVITY MANAGER SERVICES") || text.contains("DUMP TIMEOUT") {
        return Err("设备未提供完整的服务运行状态".into());
    }
    let user = format!("u{user_id}");
    let mut records = HashMap::new();
    let mut current: Option<&mut Runtime> = None;
    for line in text.lines() {
        let line = line.trim();
        if let Some(record) = line.strip_prefix("* ServiceRecord{") {
            let mut fields = record.trim_end_matches('}').split_whitespace();
            fields.next();
            current = if fields.next() == Some(user.as_str()) {
                fields
                    .next()
                    .and_then(normalize_component)
                    .map(|key| records.entry(key).or_default())
            } else {
                None
            };
        } else if let Some(record) = current.as_deref_mut() {
            if line.starts_with("app=ProcessRecord{") {
                record.process = true;
            } else if line.starts_with("isForeground=true") {
                record.foreground = true;
            } else if line.starts_with("startRequested=true") {
                record.started = true;
            }
        }
    }
    Ok(records)
}

fn parse_manifest(text: &str) -> Result<Vec<Service>, String> {
    let mut lines = text.lines();
    if lines.next() != Some("installed-services") {
        return Err("设备未提供应用服务清单".into());
    }
    Ok(lines
        .filter_map(|line| {
            let mut fields = line.splitn(4, '\t');
            Some(Service {
                component: normalize_component(fields.next()?)?,
                label: fields.next()?.into(),
                declares_foreground: fields.next()? == "true",
                restriction: fields.next()?.into(),
                state: State::Unknown,
                start_requested: false,
            })
        })
        .collect())
}

fn parse_binders(text: &str) -> Result<Vec<Binder>, String> {
    if !text
        .lines()
        .next()
        .is_some_and(|line| line.starts_with("Found "))
    {
        return Err("设备未提供系统 Binder 服务清单".into());
    }
    Ok(text
        .lines()
        .skip(1)
        .filter_map(|row| {
            let (_, entry) = row.split_once('\t')?;
            let (name, interface) = entry.rsplit_once(": [")?;
            Some(Binder {
                name: name.into(),
                interface: interface.trim_end_matches(']').into(),
            })
        })
        .collect())
}

#[tauri::command]
pub async fn list_services(mut target: Target, use_su: bool) -> Result<ServiceScan, String> {
    target.transport_id = None;
    let user_id = adb::current_android_user(&target).await?;
    let args = [&user_id.to_string()[..]];
    let (manifest, running, binders) = tokio::join!(
        adb::app_helper(&target, use_su, "InstalledServices", &args),
        adb::shell(&target, use_su, "dumpsys -t 8 activity services"),
        adb::shell(&target, use_su, "service list"),
    );
    let (mut apps, apps_error) = match manifest.and_then(|output| parse_manifest(&output)) {
        Ok(apps) => (apps, None),
        Err(error) => (Vec::new(), Some(error)),
    };
    let runtime_error = match running
        .and_then(adb::Output::checked)
        .and_then(|output| parse_runtime(&output, user_id))
    {
        Ok(mut runtime) => {
            for service in &mut apps {
                if let Some(record) = runtime.remove(&service.component) {
                    service.update(&record);
                } else {
                    service.state = State::Stopped;
                }
            }
            for (component, record) in runtime {
                let mut service = Service {
                    component,
                    label: String::new(),
                    declares_foreground: false,
                    restriction: "设备只提供了运行记录".into(),
                    state: State::Unknown,
                    start_requested: false,
                };
                service.update(&record);
                apps.push(service);
            }
            None
        }
        Err(error) => Some(error),
    };
    let (mut binders, binder_error) = match binders
        .and_then(adb::Output::checked)
        .and_then(|output| parse_binders(&output))
    {
        Ok(binders) => (binders, None),
        Err(error) => (Vec::new(), Some(error)),
    };
    apps.sort_by(|a, b| a.component.cmp(&b.component));
    binders.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(ServiceScan {
        user_id,
        apps,
        binders,
        apps_error,
        runtime_error,
        binder_error,
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ServiceAction {
    Start,
    StartForeground,
    Stop,
}

fn check_action(output: adb::Output, stop: bool) -> Result<(), String> {
    // Some Android versions print a successful stop on stderr and return a nonzero code.
    let text = format!("{}\n{}", output.text, output.error);
    if stop
        && text
            .lines()
            .any(|line| line.trim().trim_end_matches('.') == "Service stopped")
    {
        return Ok(());
    }
    if let Some(error) = text.lines().map(str::trim).find(|line| {
        line.starts_with("Error")
            || line.starts_with("Exception")
            || line.starts_with("Security exception")
            || line.starts_with("Service not stopped")
    }) {
        return Err(error.into());
    }
    output.checked()?;
    Ok(())
}

#[tauri::command]
pub async fn manage_service(
    mut target: Target,
    user_id: u32,
    component: String,
    use_su: bool,
    action: ServiceAction,
) -> Result<(), String> {
    let component = normalize_component(&component).ok_or("无效的 Android 服务组件")?;
    target.transport_id = None;
    if adb::current_android_user(&target).await? != user_id {
        return Err("当前 Android 用户已切换，请刷新服务列表".into());
    }
    let command = match action {
        ServiceAction::Start => "startservice",
        ServiceAction::StartForeground => "start-foreground-service",
        ServiceAction::Stop => "stopservice",
    };
    let output = adb::shell(
        &target,
        use_su,
        &format!(
            "am {command} --user {user_id} -n {}",
            shell_quote(&component)
        ),
    )
    .await?;
    check_action(output, matches!(action, ServiceAction::Stop))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[ignore = "requires a physical device with an exported, safe test service and split APKs"]
    async fn service_and_apk_on_connected_fixture() {
        let target = Target {
            serial: std::env::var("ADBTOOL_TEST_DEVICE").unwrap(),
            transport_id: None,
            server_port: crate::adb_service::DEFAULT_PORT,
        };
        let component = std::env::var("ADBTOOL_TEST_SERVICE").unwrap();
        let (package, _) = component.split_once('/').unwrap();
        let scan = list_services(target.clone(), false).await.unwrap();
        assert!(
            scan.apps_error.is_none()
                && scan.runtime_error.is_none()
                && scan.binder_error.is_none()
        );
        let service = scan
            .apps
            .iter()
            .find(|service| service.component == component)
            .unwrap();
        assert!(matches!(service.state, State::Stopped) && service.restriction.is_empty());
        let user = scan.user_id;
        let temp = tempfile::tempdir().unwrap();
        let apk = temp.path().join("settings.apk");
        crate::files::export_apk(
            target.clone(),
            "com.android.settings".into(),
            user,
            false,
            false,
            apk.clone(),
        )
        .await
        .unwrap();
        assert!(std::fs::read(apk).unwrap().starts_with(b"PK\x03\x04"));

        assert!(
            adb::app_has_split_apks(target.clone(), package.into(), user)
                .await
                .unwrap()
        );
        let archive = temp.path().join("split-apks.tar");
        crate::files::export_apk(
            target.clone(),
            package.into(),
            user,
            false,
            true,
            archive.clone(),
        )
        .await
        .unwrap();
        let result = std::process::Command::new("tar")
            .arg("-tf")
            .arg(archive)
            .output()
            .unwrap();
        assert!(result.status.success());
        let entries = String::from_utf8(result.stdout).unwrap();
        let paths = adb::apk_paths(&target, package, user).await.unwrap();
        assert_eq!(entries.lines().count(), paths.len());
        assert!(paths.iter().all(|path| entries
            .lines()
            .any(|entry| entry.ends_with(path.rsplit('/').next().unwrap()))));

        manage_service(
            target.clone(),
            user,
            component.clone(),
            false,
            ServiceAction::Start,
        )
        .await
        .unwrap();
        let mut started = false;
        for _ in 0..10 {
            let state = list_services(target.clone(), false).await.unwrap();
            if state.apps.iter().any(|service| {
                service.component == component
                    && matches!(service.state, State::Background)
                    && service.start_requested
            }) {
                started = true;
                break;
            }
        }
        manage_service(
            target.clone(),
            user,
            component.clone(),
            false,
            ServiceAction::Stop,
        )
        .await
        .unwrap();
        assert!(started);
        let stopped = list_services(target, false).await.unwrap();
        assert!(stopped.apps.iter().any(
            |service| service.component == component && matches!(service.state, State::Stopped)
        ));
        println!(
            "{} app services, {} Binder services, {} exported split APKs",
            scan.apps.len(),
            scan.binders.len(),
            paths.len()
        );
    }

    #[test]
    fn joins_service_components_by_user_and_normalizes_short_names() {
        let text = "ACTIVITY MANAGER SERVICES (dumpsys activity services)\n\
            * ServiceRecord{abcd u0 example.app/.Foreground}\n\
            app=ProcessRecord{1234 25:example.app/u0a11}\n\
            isForeground=true foregroundId=4\n\
            startRequested=true delayedStop=false\n\
            * ServiceRecord{bcde u0 example.app/.Bound}\n\
            app=ProcessRecord{1234 25:example.app/u0a11}\n\
            * ServiceRecord{cdef u0 example.app/.Starting}\n\
            app=null\n\
            * ServiceRecord{defg u10 example.app/.OtherUser}\n\
            app=ProcessRecord{1234 27:example.app/u10a11}";
        let runtime = parse_runtime(text, 0).unwrap();
        let manifest = "installed-services\nexample.app/example.app.Foreground\tExample\ttrue\t\n";
        let mut service = parse_manifest(manifest).unwrap().pop().unwrap();
        service.update(&runtime[&service.component]);
        assert!(matches!(service.state, State::Foreground) && service.start_requested);
        assert!(!runtime["example.app/example.app.Bound"].started);
        assert!(!runtime["example.app/example.app.Starting"].process);
        assert_eq!(runtime.len(), 3);
        assert!(parse_runtime("Permission Denial", 0).is_err());
        assert!(normalize_component("example.app/.Bad;name").is_none());
    }

    #[test]
    fn understands_binder_output_and_legacy_stop_result() {
        let binders = parse_binders(
            "Found 2 services:\n0\twifi: [android.net.IWifiManager]\n1\tservice/default: []",
        )
        .unwrap();
        assert_eq!(binders[1].name, "service/default");
        assert_eq!(binders[0].interface, "android.net.IWifiManager");
        let output = |ok, error: &str| adb::Output {
            ok,
            text: String::new(),
            error: error.into(),
        };
        assert!(check_action(output(false, "Service stopped"), true).is_ok());
        assert!(
            check_action(output(true, "Error: Not found; no service started."), false).is_err()
        );
        assert!(
            check_action(output(false, "Service not stopped: was not running."), true).is_err()
        );
    }
}
