use super::*;
use std::collections::BTreeMap;

fn invalid(message: &'static str) -> Failure {
    fail(Code::BAD_REQUEST, message)
}

fn parts(value: &Value) -> Result<Vec<Value>, Failure> {
    if let Some(text) = value.as_str() {
        return Ok(vec![json!({"type":"text","text":text})]);
    }
    value
        .as_array()
        .cloned()
        .ok_or_else(|| invalid("Expected message content"))
}

fn chat_part(block: &Value) -> Result<Value, Failure> {
    match block["type"].as_str() {
        Some("text") => Ok(json!({"type":"text","text":block["text"]})),
        Some("image") => {
            let source = &block["source"];
            let url = match source["type"].as_str() {
                Some("url") => source["url"].as_str().map(str::to_owned),
                Some("base64") => source["media_type"]
                    .as_str()
                    .zip(source["data"].as_str())
                    .map(|(mime, data)| format!("data:{mime};base64,{data}")),
                _ => None,
            }
            .ok_or_else(|| invalid("Unsupported image source"))?;
            Ok(json!({"type":"image_url","image_url":{"url":url}}))
        }
        _ => Err(invalid(
            "This OpenAI endpoint cannot accept the supplied Anthropic content block",
        )),
    }
}

pub fn request(input: Value) -> Result<Value, Failure> {
    let mut messages = Vec::new();
    if let Some(system) = input.get("system").filter(|item| !item.is_null()) {
        let blocks = parts(system)?;
        let text = blocks
            .iter()
            .filter_map(|b| b["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n");
        messages.push(json!({"role":"system","content":text}));
    }
    for message in input["messages"]
        .as_array()
        .ok_or_else(|| invalid("Expected messages"))?
    {
        let role = message["role"]
            .as_str()
            .ok_or_else(|| invalid("Expected a message role"))?;
        let mut content = Vec::new();
        let mut calls = Vec::new();
        for block in parts(&message["content"])? {
            match block["type"].as_str() {
                Some("thinking" | "redacted_thinking") => {}
                Some("tool_use") if role == "assistant" => {
                    calls.push(json!({"id":block["id"],"type":"function","function":{
                        "name":block["name"],"arguments":block["input"].to_string()
                    }}));
                }
                Some("tool_result") if role == "user" => {
                    if !content.is_empty() {
                        messages.push(json!({"role":role,"content":std::mem::take(&mut content)}));
                    }
                    let mut result = Vec::new();
                    if !block["content"].is_null() {
                        for part in parts(&block["content"])? {
                            result.push(chat_part(&part)?);
                        }
                    }
                    messages.push(
                        json!({"role":"tool","tool_call_id":block["tool_use_id"],"content":result}),
                    );
                }
                _ => content.push(chat_part(&block)?),
            }
        }
        if !calls.is_empty() {
            messages.push(json!({"role":role,"content":content,"tool_calls":calls}));
        } else if !content.is_empty() {
            messages.push(json!({"role":role,"content":content}));
        }
    }
    let stream = input["stream"] == true;
    let mut out = json!({"model":input["model"],"messages":messages,"stream":stream});
    if stream {
        out["stream_options"] = json!({"include_usage":true});
    }
    for (from, to) in [
        ("max_tokens", "max_completion_tokens"),
        ("temperature", "temperature"),
        ("top_p", "top_p"),
        ("stop_sequences", "stop"),
    ] {
        if let Some(value) = input.get(from) {
            out[to] = value.clone();
        }
    }
    if let Some(tools) = input["tools"].as_array().filter(|tools| !tools.is_empty()) {
        let mut mapped = Vec::new();
        for tool in tools {
            if tool["name"].as_str().is_none() || !tool["input_schema"].is_object() {
                return Err(invalid("Use function tools with the OpenAI endpoint"));
            }
            mapped.push(json!({"type":"function","function":{
                "name":tool["name"],"description":tool["description"].as_str().unwrap_or_default(),
                "parameters":tool["input_schema"]
            }}));
        }
        out["tools"] = json!(mapped);
        let choice = &input["tool_choice"];
        out["tool_choice"] = match choice["type"].as_str() {
            Some("any") => json!("required"),
            Some("none") => json!("none"),
            Some("tool") => json!({"type":"function","function":{"name":choice["name"]}}),
            _ => json!("auto"),
        };
        if choice["disable_parallel_tool_use"] == true {
            out["parallel_tool_calls"] = json!(false);
        }
    }
    Ok(out)
}

fn usage(data: &Value) -> Value {
    let cached = data["prompt_tokens_details"]["cached_tokens"]
        .as_u64()
        .unwrap_or(0);
    json!({
        "input_tokens":data["prompt_tokens"].as_u64().unwrap_or(0).saturating_sub(cached),
        "output_tokens":data["completion_tokens"].as_u64().unwrap_or(0),
        "cache_read_input_tokens":cached
    })
}

fn stop(reason: &str) -> &'static str {
    match reason {
        "length" => "max_tokens",
        "tool_calls" | "function_call" => "tool_use",
        "content_filter" => "refusal",
        _ => "end_turn",
    }
}

fn message(id: &Value, model: &str, content: Value, reason: Value, usage: Value) -> Value {
    json!({"type":"message","role":"assistant","id":id,"model":model,
        "content":content,"stop_reason":reason,"stop_sequence":null,"usage":usage})
}

pub async fn read_json(response: &mut reqwest::Response) -> Result<Value, Failure> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| classify_reqwest_error(&e, "reading the API response"))?
    {
        if bytes.len() + chunk.len() > 32 * 1024 * 1024 {
            return Err(fail(Code::BAD_GATEWAY, "The API response exceeds 32 MiB"));
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes)
        .map_err(|_| fail(Code::BAD_GATEWAY, "The API returned invalid JSON"))
}

pub async fn response(
    mut upstream: reqwest::Response,
    model: String,
    streaming: bool,
    responses: bool,
) -> Result<Response, Failure> {
    if !upstream.status().is_success() {
        let status = upstream.status();
        let body = read_json(&mut upstream).await.ok();
        let msg = body
            .as_ref()
            .and_then(|b| b["error"]["message"].as_str())
            .unwrap_or("The OpenAI endpoint rejected the request.");
        return Ok((
            status,
            Json(json!({"type":"error","error":{"type":"api_error","message":msg}})),
        )
            .into_response());
    }
    if streaming
        && upstream
            .headers()
            .get(header::CONTENT_TYPE)
            .is_some_and(|h| h.to_str().is_ok_and(|s| s.starts_with("text/event-stream")))
    {
        let state = ChatStream {
            model,
            ..Default::default()
        };
        let consume = if responses {
            ChatStream::consume_responses
        } else {
            ChatStream::consume
        };
        return Ok(sse(upstream, state, consume));
    }
    let mut data = read_json(&mut upstream).await?;
    if responses {
        data = responses_choice(&data);
    }
    Ok(Json(anthropic_message(&data, &model)?).into_response())
}

pub fn anthropic_message(data: &Value, model: &str) -> Result<Value, Failure> {
    let choice = data["choices"]
        .get(0)
        .ok_or_else(|| fail(Code::BAD_GATEWAY, "The OpenAI response has no choices"))?;
    let item = &choice["message"];
    let mut content = Vec::new();
    for field in ["content", "refusal"] {
        if let Some(text) = item[field].as_str().filter(|text| !text.is_empty()) {
            content.push(json!({"type":"text","text":text}));
        }
    }
    for call in item["tool_calls"].as_array().into_iter().flatten() {
        let arguments = call["function"]["arguments"].as_str().unwrap_or("{}");
        let args: Value = serde_json::from_str(arguments).map_err(|_| {
            fail(
                Code::BAD_GATEWAY,
                "The OpenAI endpoint returned invalid function arguments",
            )
        })?;
        content.push(
            json!({"type":"tool_use","id":call["id"],"name":call["function"]["name"],"input":args}),
        );
    }
    Ok(message(
        &data["id"],
        model,
        json!(content),
        json!(stop(choice["finish_reason"].as_str().unwrap_or("stop"))),
        usage(&data["usage"]),
    ))
}

pub fn event(output: &mut String, kind: &str, value: Value) {
    use std::fmt::Write;
    let _ = write!(output, "event: {kind}\ndata: {value}\n\n");
}

pub fn sse<S: Send + 'static>(
    upstream: reqwest::Response,
    state: S,
    consume: fn(&mut S, Option<&str>, &mut String) -> bool,
) -> Response {
    let stream = futures_util::stream::unfold(
        (upstream, state, Vec::<u8>::new(), String::new(), false),
        move |(mut upstream, mut state, mut pending, mut data, mut done)| async move {
            if done {
                return None;
            }
            let mut out = String::new();
            while out.is_empty() && !done {
                match upstream.chunk().await {
                    Ok(Some(chunk))
                        if pending.len() + data.len() + chunk.len() <= 16 * 1024 * 1024 =>
                    {
                        pending.extend_from_slice(&chunk);
                        let mut lines = pending.split_inclusive(|c| *c == b'\n');
                        let mut consumed = 0;
                        for line in &mut lines {
                            if !line.ends_with(b"\n") {
                                break;
                            }
                            consumed += line.len();
                            if let Some(line) = line.strip_suffix(b"\n") {
                                let line = line.strip_suffix(b"\r").unwrap_or(line);
                                if line.is_empty() && !data.is_empty() {
                                    done = consume(
                                        &mut state,
                                        Some(data.trim_end_matches('\n')),
                                        &mut out,
                                    );
                                    data.clear();
                                    if done {
                                        break;
                                    }
                                } else if let Some(value) = line.strip_prefix(b"data:") {
                                    match std::str::from_utf8(value) {
                                        Ok(value) => {
                                            data.push_str(value.strip_prefix(' ').unwrap_or(value));
                                            data.push('\n');
                                        }
                                        Err(_) => {
                                            done = true;
                                            break;
                                        }
                                    }
                                }
                            }
                        }
                        pending.drain(..consumed);
                    }
                    _ => {
                        consume(&mut state, None, &mut out);
                        done = true;
                    }
                }
            }
            (!out.is_empty()).then_some((
                Ok::<_, std::io::Error>(out),
                (upstream, state, pending, data, done),
            ))
        },
    );
    (
        [
            (header::CONTENT_TYPE, "text/event-stream"),
            (header::CACHE_CONTROL, "no-cache"),
        ],
        Body::from_stream(stream),
    )
        .into_response()
}

#[derive(Default)]
struct Function {
    id: String,
    name: String,
    arguments: String,
}

#[derive(Default)]
pub struct ChatStream {
    model: String,
    started: bool,
    text: bool,
    finish: Option<String>,
    usage: Value,
    tools: BTreeMap<u64, Function>,
}

impl ChatStream {
    pub fn new(model: String) -> Self {
        Self {
            model,
            ..Default::default()
        }
    }

    pub fn consume(&mut self, data: Option<&str>, out: &mut String) -> bool {
        if data.is_none() || data == Some("[DONE]") {
            if let Some(reason) = &self.finish {
                let mut index = usize::from(self.text);
                if self.text {
                    event(
                        out,
                        "content_block_stop",
                        json!({"type":"content_block_stop","index":0}),
                    );
                }
                for tool in self.tools.values() {
                    event(
                        out,
                        "content_block_start",
                        json!({"type":"content_block_start","index":index,
                        "content_block":{"type":"tool_use","name":tool.name,"id":tool.id,"input":{}}}),
                    );
                    event(
                        out,
                        "content_block_delta",
                        json!({"type":"content_block_delta","index":index,
                        "delta":{"type":"input_json_delta","partial_json":tool.arguments}}),
                    );
                    event(
                        out,
                        "content_block_stop",
                        json!({"type":"content_block_stop","index":index}),
                    );
                    index += 1;
                }
                event(
                    out,
                    "message_delta",
                    json!({"type":"message_delta","delta":{"stop_reason":stop(reason),"stop_sequence":null},"usage":usage(&self.usage)}),
                );
                event(out, "message_stop", json!({"type":"message_stop"}));
            } else {
                event(
                    out,
                    "error",
                    json!({"type":"error","error":{"type":"api_error","message":"The OpenAI stream ended before the final choice."}}),
                );
            }
            return true;
        }
        let Ok(chunk) = serde_json::from_str::<Value>(data.unwrap_or_default()) else {
            event(
                out,
                "error",
                json!({"type":"error","error":{"type":"api_error","message":"The OpenAI stream returned invalid JSON."}}),
            );
            return true;
        };
        if chunk.get("error").is_some() {
            event(
                out,
                "error",
                json!({"type":"error","error":{"type":"api_error","message":chunk["error"]["message"]}}),
            );
            return true;
        }
        if !chunk["usage"].is_null() {
            self.usage = chunk["usage"].clone();
        }
        let Some(choice) = chunk["choices"].get(0) else {
            return false;
        };
        if !self.started {
            self.started = true;
            event(
                out,
                "message_start",
                json!({"type":"message_start","message":message(&chunk["id"], &self.model, json!([]), Value::Null, usage(&self.usage))}),
            );
        }
        let delta = &choice["delta"];
        for field in ["content", "refusal"] {
            if let Some(text) = delta[field].as_str().filter(|text| !text.is_empty()) {
                if !self.text {
                    self.text = true;
                    event(
                        out,
                        "content_block_start",
                        json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}),
                    );
                }
                event(
                    out,
                    "content_block_delta",
                    json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":text}}),
                );
            }
        }
        for item in delta["tool_calls"].as_array().into_iter().flatten() {
            let tool = self
                .tools
                .entry(item["index"].as_u64().unwrap_or(0))
                .or_default();
            tool.id.push_str(item["id"].as_str().unwrap_or_default());
            tool.name
                .push_str(item["function"]["name"].as_str().unwrap_or_default());
            tool.arguments
                .push_str(item["function"]["arguments"].as_str().unwrap_or_default());
            if tool.arguments.len() > 4 * 1024 * 1024 || self.tools.len() > 256 {
                event(
                    out,
                    "error",
                    json!({"type":"error","error":{"type":"api_error","message":"The OpenAI stream exceeded the tool call limit."}}),
                );
                return true;
            }
        }
        if let Some(reason) = choice["finish_reason"].as_str() {
            self.finish = Some(reason.to_owned());
        }
        false
    }
}

pub fn responses_request(chat: &Value) -> Value {
    let mut input = Vec::new();
    for message in chat["messages"].as_array().into_iter().flatten() {
        let role = message["role"].as_str().unwrap_or("user");
        let content: Vec<_> = message["content"].as_array().into_iter().flatten()
            .map(|part| {
                if part["type"] == "image_url" {
                    json!({"type":"input_image","image_url":part["image_url"]["url"],"detail":"auto"})
                } else {
                    json!({"type":if role == "assistant" { "output_text" } else {"input_text"},"text":part["text"]})
                }
            }).collect();
        if role == "tool" {
            input.push(json!({"type":"function_call_output","call_id":message["tool_call_id"],"output":content}));
        } else if let Some(text) = message["content"].as_str() {
            input.push(json!({"type":"message","role":if role == "system" {"developer"} else {role},"content":text}));
        } else if !content.is_empty() {
            input.push(json!({"type":"message","role":role,"content":content}));
        }
        for call in message["tool_calls"].as_array().into_iter().flatten() {
            input.push(
                json!({"type":"function_call","call_id":call["id"],"name":call["function"]["name"],
                "arguments":call["function"]["arguments"]}),
            );
        }
    }
    let mut result =
        json!({"model":chat["model"],"input":input,"stream":chat["stream"],"store":false});
    for (from, to) in [
        ("max_completion_tokens", "max_output_tokens"),
        ("temperature", "temperature"),
        ("top_p", "top_p"),
        ("parallel_tool_calls", "parallel_tool_calls"),
    ] {
        if let Some(value) = chat.get(from) {
            result[to] = value.clone();
        }
    }
    if result["max_output_tokens"].is_null() {
        if let Some(max) = chat.get("max_tokens") {
            result["max_output_tokens"] = max.clone();
        }
    }
    if let Some(tools) = chat["tools"].as_array() {
        let mut mapped = Vec::new();
        for tool in tools {
            let mut item = tool["function"].clone();
            item["type"] = json!("function");
            item["strict"] = json!(false);
            mapped.push(item);
        }
        result["tools"] = json!(mapped);
        let choice = &chat["tool_choice"];
        result["tool_choice"] = if choice.is_string() {
            choice.clone()
        } else {
            json!({"type":"function","name":choice["function"]["name"]})
        };
    }
    result
}

fn responses_usage(value: &Value) -> Value {
    json!({"prompt_tokens":value["input_tokens"],"completion_tokens":value["output_tokens"],
        "prompt_tokens_details":{"cached_tokens":value["input_tokens_details"]["cached_tokens"]}})
}

pub fn responses_choice(value: &Value) -> Value {
    let mut content = String::new();
    let mut calls = Vec::new();
    for item in value["output"].as_array().into_iter().flatten() {
        match item["type"].as_str() {
            Some("message") => {
                for part in item["content"].as_array().into_iter().flatten() {
                    content.push_str(
                        part["text"]
                            .as_str()
                            .or_else(|| part["refusal"].as_str())
                            .unwrap_or_default(),
                    );
                }
            }
            Some("function_call") => {
                calls.push(json!({"id":item["call_id"],"type":"function","function":{
                    "name":item["name"],"arguments":item["arguments"]
                }}))
            }
            _ => {}
        }
    }
    let finish = responses_finish(value, !calls.is_empty());
    json!({"id":value["id"],"usage":responses_usage(&value["usage"]),"choices":[{"finish_reason":finish,
        "message":{"content":content,"tool_calls":calls}}]})
}

fn responses_finish(value: &Value, tools: bool) -> &'static str {
    match value["incomplete_details"]["reason"].as_str() {
        Some("max_output_tokens") => "length",
        Some("content_filter") => "content_filter",
        _ if tools => "tool_calls",
        _ => "stop",
    }
}

impl ChatStream {
    pub fn consume_responses(&mut self, data: Option<&str>, out: &mut String) -> bool {
        let Some(value) = data.and_then(|data| serde_json::from_str::<Value>(data).ok()) else {
            return self.consume(None, out);
        };
        let delta = match value["type"].as_str() {
            Some("response.created") => {
                return self.consume(
                    Some(
                        &json!({"id":value["response"]["id"],"choices":[{"delta":{}}]}).to_string(),
                    ),
                    out,
                );
            }
            Some("response.output_text.delta" | "response.refusal.delta") => {
                json!({"content":value["delta"]})
            }
            Some("response.output_item.added") if value["item"]["type"] == "function_call" => {
                json!({"tool_calls":[{"index":value["output_index"],"id":value["item"]["call_id"],
                    "function":{"name":value["item"]["name"],"arguments":value["item"]["arguments"]}}]})
            }
            Some("response.function_call_arguments.delta") => {
                json!({"tool_calls":[{"index":value["output_index"],"function":{"arguments":value["delta"]}}]})
            }
            Some("response.completed" | "response.incomplete") => {
                self.finish =
                    Some(responses_finish(&value["response"], !self.tools.is_empty()).into());
                self.usage = responses_usage(&value["response"]["usage"]);
                return self.consume(Some("[DONE]"), out);
            }
            Some("error" | "response.failed") => {
                let message = value["message"]
                    .as_str()
                    .or_else(|| value["response"]["error"]["message"].as_str())
                    .unwrap_or("The OpenAI Responses request failed.");
                return self.consume(Some(&json!({"error":{"message":message}}).to_string()), out);
            }
            _ => return false,
        };
        self.consume(Some(&json!({"choices":[{"delta":delta}]}).to_string()), out)
    }
}
