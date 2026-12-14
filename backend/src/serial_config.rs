//! 串口连接表单配置暂存（issue #363）。
//!
//! 宿主推给 webview 的 `connection` 上下文不带 `external_config`，串口连接也没有密码字段
//! （不会进入 `NonSshCredentials`）。在 `connection/connect` 收到 `protocol == "serial"` 时，
//! 按 `connectionId` 暂存纯非敏感线路参数，供工作台经 `connection/protocol` 取回并直启
//! `serial/start`；`connection/disconnect` 即清，容量 256 封顶。

use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

/// 与 `serial_session::checked_baud_rate` 对齐的合法波特率区间。
pub const SERIAL_BAUD_MIN: u32 = 50;
pub const SERIAL_BAUD_MAX: u32 = 4_000_000;

/// 封顶防泄漏：正常使用远达不到；超出时挤掉最旧的一条（插入序）。
const MAX_ENTRIES: usize = 256;

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct SerialConnectionConfig {
    pub port_name: String,
    pub baud_rate: Option<u32>,
    pub data_bits: Option<String>,
    pub parity: Option<String>,
    pub stop_bits: Option<String>,
    pub backspace_mode: Option<String>,
}

impl SerialConnectionConfig {
    /// 严格解析串口表单配置：未显式填写波特率时返回 `baud_rate: None`（前端默认 115200）；
    /// 显式选择 `custom` 或填入越界/非法值时报错，避免静默降级为 115200 导致串口乱码。
    pub fn from_connection_validated(connection: &Value) -> Result<Self, String> {
        let config = connection.get("external_config").and_then(Value::as_object);
        let baud_rate = validate_serial_baud_rate(config)?;
        let port_name = config
            .and_then(|map| map.get("serial_port"))
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or_default()
            .to_string();
        let data_bits = match optional_trimmed_str(config, "serial_data_bits").as_deref() {
            Some("7") => Some("7".to_string()),
            Some("8") => Some("8".to_string()),
            _ => None,
        };
        let parity = match optional_trimmed_str(config, "serial_parity").as_deref() {
            Some("none") => Some("none".to_string()),
            Some("even") => Some("even".to_string()),
            Some("odd") => Some("odd".to_string()),
            _ => None,
        };
        let stop_bits = match optional_trimmed_str(config, "serial_stop_bits").as_deref() {
            Some("1") => Some("1".to_string()),
            Some("2") => Some("2".to_string()),
            _ => None,
        };
        let backspace_mode = match optional_trimmed_str(config, "serial_backspace").as_deref() {
            Some("del") => Some("del".to_string()),
            Some("ctrl_h") => Some("ctrl_h".to_string()),
            _ => None,
        };
        Ok(Self {
            port_name,
            baud_rate,
            data_bits,
            parity,
            stop_bits,
            backspace_mode,
        })
    }

    pub fn to_json(&self) -> Value {
        let mut object = Map::new();
        if !self.port_name.is_empty() {
            object.insert("portName".to_string(), json!(self.port_name));
        }
        if let Some(baud) = self.baud_rate {
            object.insert("baudRate".to_string(), json!(baud));
        }
        if let Some(bits) = &self.data_bits {
            object.insert("dataBits".to_string(), json!(bits));
        }
        if let Some(parity) = &self.parity {
            object.insert("parity".to_string(), json!(parity));
        }
        if let Some(stop) = &self.stop_bits {
            object.insert("stopBits".to_string(), json!(stop));
        }
        if let Some(backspace) = &self.backspace_mode {
            object.insert("backspaceMode".to_string(), json!(backspace));
        }
        Value::Object(object)
    }
}

fn optional_trimmed_str(config: Option<&Map<String, Value>>, key: &str) -> Option<String> {
    config
        .and_then(|map| map.get(key))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

/// 严格解析单个波特率字段（正整数或纯数字字符串，且落在 50..=4_000_000）。
pub fn parse_serial_baud_value(value: Option<&Value>) -> Option<u32> {
    let raw = match value? {
        Value::Number(num) => num.as_u64()?,
        Value::String(text) => {
            let trimmed = text.trim();
            if trimmed.is_empty() || !trimmed.bytes().all(|byte| byte.is_ascii_digit()) {
                return None;
            }
            trimmed.parse::<u64>().ok()?
        }
        _ => return None,
    };
    let baud = u32::try_from(raw).ok()?;
    (SERIAL_BAUD_MIN..=SERIAL_BAUD_MAX)
        .contains(&baud)
        .then_some(baud)
}

/// 解析连接表单波特率：`serial_baud == "custom"` 时只取 `serial_baud_custom`，
/// 否则直接解析 `serial_baud`（兼容预设与直接写入的任意合法数值，忽略残留 custom 值）。
pub fn resolve_serial_baud_rate(config: Option<&Map<String, Value>>) -> Option<u32> {
    let map = config?;
    let baud_field = map.get("serial_baud");
    let is_custom = baud_field
        .and_then(Value::as_str)
        .map(|text| text.trim().eq_ignore_ascii_case("custom"))
        .unwrap_or(false);
    if is_custom {
        parse_serial_baud_value(map.get("serial_baud_custom"))
    } else {
        parse_serial_baud_value(baud_field)
    }
}

/// 严格校验串口表单波特率：缺省/空串放行（返回 `Ok(None)`）；显式填写非法值或
/// `serial_baud == "custom"` 但 `serial_baud_custom` 缺省/越界时返回可读错误。
pub fn validate_serial_baud_rate(
    config: Option<&Map<String, Value>>,
) -> Result<Option<u32>, String> {
    let Some(map) = config else {
        return Ok(None);
    };
    let Some(baud_field) = map.get("serial_baud") else {
        return Ok(None);
    };
    let is_blank = matches!(baud_field, Value::Null)
        || baud_field
            .as_str()
            .map(|text| text.trim().is_empty())
            .unwrap_or(false);
    if is_blank {
        return Ok(None);
    }
    resolve_serial_baud_rate(Some(map))
        .map(Some)
        .ok_or_else(|| {
            format!(
                "Serial baud rate must be an integer between {SERIAL_BAUD_MIN} and {SERIAL_BAUD_MAX}"
            )
        })
}

struct Entry {
    config: SerialConnectionConfig,
    inserted_at: std::time::Instant,
}

#[derive(Clone, Default)]
pub struct SerialConfigRegistry {
    entries: Arc<Mutex<HashMap<String, Entry>>>,
}

impl SerialConfigRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn store(&self, connection_id: &str, config: SerialConnectionConfig) {
        if connection_id.is_empty() {
            return;
        }
        let mut entries = self
            .entries
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        if entries.len() >= MAX_ENTRIES && !entries.contains_key(connection_id) {
            if let Some(oldest) = entries
                .iter()
                .min_by_key(|(_, entry)| entry.inserted_at)
                .map(|(id, _)| id.clone())
            {
                entries.remove(&oldest);
            }
        }
        entries.insert(
            connection_id.to_string(),
            Entry {
                config,
                inserted_at: std::time::Instant::now(),
            },
        );
    }

    pub fn get(&self, connection_id: &str) -> Option<SerialConnectionConfig> {
        let entries = self
            .entries
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        entries.get(connection_id).map(|entry| entry.config.clone())
    }

    pub fn drop_connection(&self, connection_id: &str) {
        if connection_id.is_empty() {
            return;
        }
        self.entries
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .remove(connection_id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::RuntimeEndpoint;

    #[test]
    fn resolves_preset_high_speed_and_custom_baud_rates() {
        let preset = json!({ "serial_baud": "1500000", "serial_baud_custom": 74880 });
        assert_eq!(
            resolve_serial_baud_rate(preset.as_object()),
            Some(1_500_000)
        );

        let custom_num = json!({ "serial_baud": "custom", "serial_baud_custom": 1_500_000 });
        assert_eq!(
            resolve_serial_baud_rate(custom_num.as_object()),
            Some(1_500_000)
        );

        let custom_str = json!({ "serial_baud": "custom", "serial_baud_custom": "74880" });
        assert_eq!(
            resolve_serial_baud_rate(custom_str.as_object()),
            Some(74_880)
        );

        let legacy_direct = json!({ "serial_baud": 2_000_000 });
        assert_eq!(
            resolve_serial_baud_rate(legacy_direct.as_object()),
            Some(2_000_000)
        );

        // 边界值与非法输入：绝不静默截断或放行越界值。
        for bad in [
            json!({ "serial_baud": "custom" }),
            json!({ "serial_baud": "custom", "serial_baud_custom": 49 }),
            json!({ "serial_baud": "custom", "serial_baud_custom": 4_000_001 }),
            json!({ "serial_baud": "custom", "serial_baud_custom": 115200.5 }),
            json!({ "serial_baud": "custom", "serial_baud_custom": "1500000abc" }),
            json!({ "serial_baud": "custom", "serial_baud_custom": -115200 }),
            json!({ "serial_baud": "" }),
        ] {
            assert_eq!(resolve_serial_baud_rate(bad.as_object()), None, "bad={bad}");
        }
    }

    #[test]
    fn extracts_and_serializes_serial_connection_config() {
        let conn = json!({
            "id": "serial-1",
            "external_config": {
                "protocol": "serial",
                "serial_port": " /dev/ttyUSB0 ",
                "serial_baud": "custom",
                "serial_baud_custom": 1_500_000,
                "serial_data_bits": "8",
                "serial_parity": "even",
                "serial_stop_bits": "2",
                "serial_backspace": "ctrl_h"
            }
        });
        let parsed = SerialConnectionConfig::from_connection_validated(&conn)
            .expect("valid custom serial config");
        assert_eq!(
            parsed.to_json(),
            json!({
                "portName": "/dev/ttyUSB0",
                "baudRate": 1_500_000,
                "dataBits": "8",
                "parity": "even",
                "stopBits": "2",
                "backspaceMode": "ctrl_h"
            })
        );
    }

    #[test]
    fn registry_round_trips_drops_and_caps_entries() {
        let registry = SerialConfigRegistry::new();
        let cfg = SerialConnectionConfig {
            port_name: "COM3".to_string(),
            baud_rate: Some(1_500_000),
            ..Default::default()
        };
        registry.store("", cfg.clone());
        assert_eq!(registry.get(""), None);

        registry.store("serial-1", cfg.clone());
        assert_eq!(registry.get("serial-1"), Some(cfg));
        registry.drop_connection("serial-1");
        assert_eq!(registry.get("serial-1"), None);

        for index in 0..(MAX_ENTRIES + 8) {
            registry.store(
                &format!("serial-{index}"),
                SerialConnectionConfig::default(),
            );
        }
        let entries = registry
            .entries
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        assert!(entries.len() <= MAX_ENTRIES);
    }

    #[test]
    fn serial_runtime_endpoint_allows_absent_tcp_host_and_port() {
        let endpoint = RuntimeEndpoint::from_lifecycle_params(&json!({
            "connection": {
                "id": "serial-1",
                "external_config": {
                    "protocol": "serial",
                    "serial_port": "/dev/ttyUSB0",
                    "serial_baud": "1500000"
                }
            }
        }))
        .expect("serial connection without TCP host/port must parse");
        assert_eq!(endpoint.connection_id, "serial-1");
        assert_eq!(endpoint.protocol, "serial");
        assert_eq!(endpoint.host, "");
        assert_eq!(endpoint.port, 0);

        // TCP 协议仍强校验 host/port，不能被串口豁免放松。
        let ssh_missing_host = RuntimeEndpoint::from_lifecycle_params(&json!({
            "connection": {
                "id": "ssh-1",
                "external_config": { "protocol": "ssh" }
            }
        }));
        assert!(ssh_missing_host.is_err());
    }

    #[test]
    fn high_speed_and_nonstandard_bauds_align_with_serial_session_bounds() {
        for baud in [
            SERIAL_BAUD_MIN,
            74_880,
            460_800,
            921_600,
            1_500_000,
            2_000_000,
            SERIAL_BAUD_MAX,
        ] {
            assert_eq!(
                crate::serial_session::checked_baud_rate(baud).unwrap(),
                baud
            );
            assert_eq!(parse_serial_baud_value(Some(&json!(baud))), Some(baud));
        }
        for bad in [SERIAL_BAUD_MIN - 1, SERIAL_BAUD_MAX + 1] {
            assert!(crate::serial_session::checked_baud_rate(bad).is_err());
            assert_eq!(parse_serial_baud_value(Some(&json!(bad))), None);
        }
    }

    #[test]
    fn validated_serial_config_rejects_out_of_range_custom_baud_and_allows_blank() {
        let blank = SerialConnectionConfig::from_connection_validated(&json!({
            "id": "serial-blank",
            "external_config": { "protocol": "serial", "serial_port": "/dev/ttyUSB0" }
        }))
        .expect("missing serial_baud falls back to default");
        assert_eq!(blank.baud_rate, None);

        let err = SerialConnectionConfig::from_connection_validated(&json!({
            "id": "serial-bad",
            "external_config": {
                "protocol": "serial",
                "serial_baud": "custom",
                "serial_baud_custom": 5_000_000
            }
        }))
        .unwrap_err();
        assert!(err.contains("50") && err.contains("4000000"), "err={err}");

        let missing_custom = SerialConnectionConfig::from_connection_validated(&json!({
            "id": "serial-missing-custom",
            "external_config": { "protocol": "serial", "serial_baud": "custom" }
        }));
        assert!(missing_custom.is_err());
    }
}
