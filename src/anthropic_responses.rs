use super::*;
use std::collections::{BTreeMap, HashSet};

fn invalid(message: &'static str) -> Failure {
    fail(Code::BAD_REQUEST, message)
}

pub struct Adapter {
    chat: bool,
    model: String,
    custom: HashSet<String>,
}

fn text_block(text: &Value) -> Value {
    json!({"type":"text","text":text})
}

fn blocks(value: &Value) -> Result<Vec<Value>, Failure> {
    if value.is_string() {
        return Ok(vec![text_block(value)]);
    }
    let mut result = Vec::new();
    for part in value.as_array().into_iter().flatten() {
        match part["type"].as_str() {
            Some("input_text" | "output_text" | "text") => result.push(text_block(&part["text"])),
            Some("refusal") => result.push(text_block(&part["refusal"])),
            Some("input_image" | "image_url") => {
                let url = part["image_url"]
                    .as_str()
                    .or_else(|| part["image_url"]["url"].as_str())
                    .ok_or_else(|| invalid("Expected an image URL"))?;
                let source = if let Some((mime, data)) = url
                    .strip_prefix("data:")
                    .and_then(|u| u.split_once(";base64,"))
                {
                    json!({"type":"base64","media_type":mime,"data":data})
                } else {
                    json!({"type":"url","url":url})
                };
                result.push(json!({"type":"image","source":source}));
            }
            _ => {
                return Err(invalid(
                    "This Anthropic endpoint cannot accept the supplied OpenAI content part",
                ))
            }
        }
    }
    Ok(result)
}

fn push(messages: &mut Vec<Value>, role: &str, content: Vec<Value>) {
    if content.is_empty() {
        return;
    }
    match messages.last_mut() {
        Some(last) if last["role"] == role => {
            if let Some(blocks) = last["content"].as_array_mut() {
                blocks.extend(content);
            }
        }
        _ => messages.push(json!({"role":role,"content":content})),
    }
}

fn function(id: &Value, name: &Value, arguments: &Value, custom: bool) -> Result<Value, Failure> {
    let args = if custom {
        json!({"input":arguments})
    } else {
        serde_json::from_str::<Value>(arguments.as_str().unwrap_or("{}"))
            .map_err(|_| invalid("Expected JSON function arguments"))?
    };
    Ok(json!({"type":"tool_use","id":id,"name":name,"input":args}))
}

pub fn request(input: Value, chat: bool, model: String) -> Result<(Value, Adapter), Failure> {
    if input
        .get("previous_response_id")
        .is_some_and(|id| !id.is_null())
        || input.get("conversation").is_some_and(|id| !id.is_null())
    {
        return Err(invalid(
            "Send the full conversation to route this request to an Anthropic endpoint",
        ));
    }
    let mut custom = HashSet::new();
    let mut tools = Vec::new();
    for tool in input["tools"].as_array().into_iter().flatten() {
        let config = tool.get("function").unwrap_or(tool);
        let Some(name) = config["name"].as_str() else {
            continue;
        };
        let schema = match tool["type"].as_str() {
            Some("function") => config
                .get("parameters")
                .filter(|schema| schema.is_object())
                .cloned()
                .unwrap_or_else(|| json!({"type":"object","properties":{}})),
            Some("custom") => {
                custom.insert(name.to_owned());
                json!({"type":"object","properties":{"input":{"type":"string"}},"required":["input"]})
            }
            _ => continue,
        };
        tools.push(json!({"name":name,"description":config["description"].as_str().unwrap_or_default(),"input_schema":schema}));
    }
    let mut system = blocks(&input["instructions"])?;
    let mut messages = Vec::new();
    let source = if chat {
        &input["messages"]
    } else {
        &input["input"]
    };
    if source.is_string() {
        push(&mut messages, "user", blocks(source)?);
    }
    for item in source.as_array().into_iter().flatten() {
        match item["type"].as_str() {
            Some("reasoning") => continue,
            Some("function_call" | "custom_tool_call") => {
                let native = item["type"] == "custom_tool_call";
                let args = if native {
                    &item["input"]
                } else {
                    &item["arguments"]
                };
                push(
                    &mut messages,
                    "assistant",
                    vec![function(&item["call_id"], &item["name"], args, native)?],
                );
                continue;
            }
            Some("function_call_output" | "custom_tool_call_output") => {
                push(
                    &mut messages,
                    "user",
                    vec![
                        json!({"type":"tool_result","tool_use_id":item["call_id"],"content":blocks(&item["output"])?}),
                    ],
                );
                continue;
            }
            _ => {}
        }
        let mut content = blocks(&item["content"])?;
        match item["role"].as_str() {
            Some("system" | "developer") => system.append(&mut content),
            Some("assistant") => {
                for call in item["tool_calls"].as_array().into_iter().flatten() {
                    content.push(function(
                        &call["id"],
                        &call["function"]["name"],
                        &call["function"]["arguments"],
                        false,
                    )?);
                }
                push(&mut messages, "assistant", content);
            }
            Some("user") => push(&mut messages, "user", content),
            Some("tool") => push(
                &mut messages,
                "user",
                vec![
                    json!({"type":"tool_result","tool_use_id":item["tool_call_id"],"content":content}),
                ],
            ),
            _ => {
                return Err(invalid(
                    "This Anthropic endpoint cannot accept the supplied OpenAI input item",
                ))
            }
        }
    }
    if messages.is_empty() {
        return Err(invalid("Expected at least one conversation message"));
    }
    let max = ["max_output_tokens", "max_completion_tokens", "max_tokens"]
        .iter()
        .find_map(|name| input[*name].as_u64())
        .unwrap_or(4096);
    let mut body = json!({"model":input["model"],"messages":messages,
        "max_tokens":max,"stream":input["stream"] == true});
    if !system.is_empty() {
        body["system"] = json!(system);
    }
    if !tools.is_empty() {
        body["tools"] = json!(tools);
        let choice = &input["tool_choice"];
        let mut mapped = match choice.as_str() {
            Some("none") => json!({"type":"none"}),
            Some("required") => json!({"type":"any"}),
            _ => match choice
                .get("name")
                .or_else(|| choice["function"].get("name"))
            {
                Some(name) => json!({"type":"tool","name":name}),
                None => json!({"type":"auto"}),
            },
        };
        if input["parallel_tool_calls"] == false && mapped["type"] != "none" {
            mapped["disable_parallel_tool_use"] = json!(true);
        }
        body["tool_choice"] = mapped;
    }
    for key in ["temperature", "top_p"] {
        if let Some(v) = input.get(key).filter(|v| !v.is_null()) {
            body[key] = v.clone();
        }
    }
    if let Some(stop) = input.get("stop").filter(|v| !v.is_null()) {
        body["stop_sequences"] = if stop.is_string() {
            json!([stop])
        } else {
            stop.clone()
        };
    }
    Ok((
        body,
        Adapter {
            chat,
            model,
            custom,
        },
    ))
}

fn token_usage(data: &Value, chat: bool) -> Value {
    let cached = data["cache_read_input_tokens"].as_u64().unwrap_or(0);
    let input = data["input_tokens"].as_u64().unwrap_or(0)
        + cached
        + data["cache_creation_input_tokens"].as_u64().unwrap_or(0);
    let output = data["output_tokens"].as_u64().unwrap_or(0);
    if chat {
        json!({"prompt_tokens":input,"completion_tokens":output,"total_tokens":input+output,"prompt_tokens_details":{"cached_tokens":cached}})
    } else {
        json!({"input_tokens":input,"output_tokens":output,"total_tokens":input+output,
            "input_tokens_details":{"cached_tokens":cached},"output_tokens_details":{"reasoning_tokens":0}})
    }
}

impl Adapter {
    pub fn chat(model: String) -> Self {
        Self {
            chat: true,
            model,
            custom: HashSet::new(),
        }
    }

    pub async fn from_openai(
        self,
        mut upstream: reqwest::Response,
        streaming: bool,
        responses: bool,
    ) -> Result<Response, Failure> {
        if !upstream.status().is_success() {
            return self.response(upstream, streaming).await;
        }
        if streaming
            && upstream
                .headers()
                .get(header::CONTENT_TYPE)
                .is_some_and(|h| h.to_str().is_ok_and(|s| s.starts_with("text/event-stream")))
        {
            let parser = openai_messages::ChatStream::new(self.model.clone());
            let state = (parser, Reply::new(self), responses);
            return Ok(openai_messages::sse(
                upstream,
                state,
                |(parser, reply, responses), data, out| {
                    let mut intermediate = String::new();
                    let done = if *responses {
                        parser.consume_responses(data, &mut intermediate)
                    } else {
                        parser.consume(data, &mut intermediate)
                    };
                    for line in intermediate
                        .lines()
                        .filter_map(|line| line.strip_prefix("data: "))
                    {
                        if reply.consume(Some(line), out) {
                            return true;
                        }
                    }
                    done
                },
            ));
        }
        let mut data = openai_messages::read_json(&mut upstream).await?;
        if responses {
            data = openai_messages::responses_choice(&data);
        }
        let message = openai_messages::anthropic_message(&data, &self.model)?;
        let content = message["content"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        Ok(Json(self.result(
            message["id"].as_str().unwrap_or("response"),
            content,
            &message["stop_reason"],
            &message["usage"],
        ))
        .into_response())
    }

    fn item(&self, id: &str, index: usize, block: &Value) -> Option<Value> {
        match block["type"].as_str() {
            Some("text") => Some(json!({"type":"message","id":format!("{id}_{index}"),
                "role":"assistant","status":"completed","content":[{"type":"output_text","text":block["text"],"annotations":[]}]})),
            Some("tool_use") => {
                let name = block["name"].as_str().unwrap_or_default();
                if self.custom.contains(name) {
                    Some(
                        json!({"type":"custom_tool_call","id":format!("{id}_{index}"),
                        "call_id":block["id"],"name":name,"input":block["input"]["input"].as_str().unwrap_or_default(),"status":"completed"}),
                    )
                } else {
                    Some(json!({"type":"function_call","id":format!("{id}_{index}"),
                        "call_id":block["id"],"name":name,"arguments":block["input"].to_string(),"status":"completed"}))
                }
            }
            _ => None,
        }
    }

    fn result(&self, id: &str, blocks: &[Value], stop: &Value, usage: &Value) -> Value {
        if self.chat {
            let text = blocks
                .iter()
                .filter_map(|b| b["text"].as_str())
                .collect::<String>();
            let calls: Vec<Value> = blocks.iter().filter(|b| b["type"] == "tool_use")
                .map(|b| json!({"id":b["id"],"type":"function","function":{"name":b["name"],"arguments":b["input"].to_string()}})).collect();
            let finish = match stop.as_str() {
                Some("max_tokens") => "length",
                Some("tool_use") => "tool_calls",
                Some("refusal") => "content_filter",
                _ => "stop",
            };
            let mut item = json!({"role":"assistant","content":text});
            if !calls.is_empty() {
                item["tool_calls"] = json!(calls);
            }
            json!({"id":id,"object":"chat.completion","created":now()/1000,"model":self.model,
                "choices":[{"index":0,"message":item,"finish_reason":finish}],"usage":token_usage(usage,true)})
        } else {
            let items: Vec<Value> = blocks
                .iter()
                .enumerate()
                .filter_map(|(i, b)| self.item(id, i, b))
                .collect();
            let incomplete = stop == "max_tokens";
            json!({"id":id,"object":"response","created_at":now()/1000,"model":self.model,"output":items,
                "status":if incomplete {"incomplete"} else {"completed"},
                "incomplete_details":if incomplete {json!({"reason":"max_output_tokens"})} else {Value::Null},
                "error":null,"usage":token_usage(usage,false)})
        }
    }

    pub async fn response(
        self,
        mut upstream: reqwest::Response,
        streaming: bool,
    ) -> Result<Response, Failure> {
        if !upstream.status().is_success() {
            let status = upstream.status();
            let data = openai_messages::read_json(&mut upstream).await.ok();
            let reason = data
                .as_ref()
                .and_then(|v| v["error"]["message"].as_str())
                .unwrap_or("The Anthropic endpoint rejected the request.");
            return Ok((
                status,
                Json(json!({"error":{"type":"api_error","message":reason}})),
            )
                .into_response());
        }
        if streaming
            && upstream
                .headers()
                .get(header::CONTENT_TYPE)
                .is_some_and(|h| h.to_str().is_ok_and(|s| s.starts_with("text/event-stream")))
        {
            return Ok(openai_messages::sse(
                upstream,
                Reply::new(self),
                Reply::consume,
            ));
        }
        let data = openai_messages::read_json(&mut upstream).await?;
        let blocks = data["content"]
            .as_array()
            .ok_or_else(|| fail(Code::BAD_GATEWAY, "Expected an Anthropic Messages response"))?;
        Ok(Json(self.result(
            data["id"].as_str().unwrap_or("response"),
            blocks,
            &data["stop_reason"],
            &data["usage"],
        ))
        .into_response())
    }
}

struct Reply {
    adapter: Adapter,
    id: String,
    blocks: BTreeMap<usize, (Value, String)>,
    usage: Value,
    stop: Value,
    sequence: u32,
}

impl Reply {
    fn new(adapter: Adapter) -> Self {
        Self {
            adapter,
            id: String::new(),
            blocks: BTreeMap::new(),
            usage: json!({}),
            stop: Value::Null,
            sequence: 0,
        }
    }

    fn event(&mut self, out: &mut String, kind: &str, mut data: Value) {
        data["type"] = json!(kind);
        data["sequence_number"] = json!(self.sequence);
        self.sequence += 1;
        openai_messages::event(out, kind, data);
    }

    fn chat(&self, out: &mut String, delta: Value, finish: Value) {
        use std::fmt::Write;
        let chunk = json!({"id":self.id,"object":"chat.completion.chunk","created":now()/1000,"model":self.adapter.model,
            "choices":[{"index":0,"delta":delta,"finish_reason":finish}]});
        let _ = write!(out, "data: {chunk}\n\n");
    }

    fn consume(&mut self, data: Option<&str>, out: &mut String) -> bool {
        let value = data.and_then(|s| serde_json::from_str::<Value>(s).ok()).unwrap_or_else(|| {
            json!({"type":"error","error":{"type":"api_error","message":"The Anthropic stream ended before completing the response."}})
        });
        let index = value["index"].as_u64().unwrap_or(0) as usize;
        match value["type"].as_str() {
            Some("message_start") => {
                let m = &value["message"];
                self.id = m["id"].as_str().unwrap_or("response").to_owned();
                self.usage = m["usage"].clone();
                if self.adapter.chat {
                    self.chat(out, json!({"role":"assistant"}), Value::Null);
                } else {
                    let mut r = self
                        .adapter
                        .result(&self.id, &[], &Value::Null, &self.usage);
                    r["status"] = json!("in_progress");
                    r["usage"] = Value::Null;
                    self.event(out, "response.created", json!({"response":r}));
                }
            }
            Some("content_block_start") => {
                let block = value["content_block"].clone();
                self.blocks.insert(index, (block.clone(), String::new()));
                if self.adapter.chat {
                    if block["type"] == "tool_use" {
                        self.chat(
                            out,
                            json!({"tool_calls":[{"index":index,"id":block["id"],"type":"function",
                            "function":{"name":block["name"],"arguments":""}}]}),
                            Value::Null,
                        );
                    }
                } else if let Some(mut item) = self.adapter.item(&self.id, index, &block) {
                    item["status"] = json!("in_progress");
                    if block["type"] == "tool_use" {
                        let key = if item["type"] == "custom_tool_call" {
                            "input"
                        } else {
                            "arguments"
                        };
                        item[key] = json!("");
                    }
                    self.event(
                        out,
                        "response.output_item.added",
                        json!({"output_index":index,"item":item}),
                    );
                }
            }
            Some("content_block_delta") => {
                let delta = &value["delta"];
                if let Some((block, args)) = self.blocks.get_mut(&index) {
                    if let Some(text) = delta["text"].as_str() {
                        if let Some(Value::String(prior)) = block.get_mut("text") {
                            prior.push_str(text);
                        }
                        if self.adapter.chat {
                            self.chat(out, json!({"content":text}), Value::Null);
                        } else {
                            self.event(out,"response.output_text.delta",json!({"output_index":index,
                                "item_id":format!("{}_{index}",self.id),"content_index":0,"delta":text,"logprobs":[]}));
                        }
                    } else if let Some(fragment) = delta["partial_json"].as_str() {
                        args.push_str(fragment);
                        let custom = self
                            .adapter
                            .custom
                            .contains(block["name"].as_str().unwrap_or(""));
                        if self.adapter.chat {
                            self.chat(out,json!({"tool_calls":[{"index":index,"function":{"arguments":fragment}}]}),Value::Null);
                        } else if !custom {
                            self.event(
                                out,
                                "response.function_call_arguments.delta",
                                json!({"output_index":index,
                                "item_id":format!("{}_{index}",self.id),"delta":fragment}),
                            );
                        }
                    }
                }
            }
            Some("content_block_stop") => {
                if let Some((block, args)) = self.blocks.get_mut(&index) {
                    if !args.is_empty() {
                        let Ok(input) = serde_json::from_str::<Value>(args) else {
                            self.event(out,"error",json!({"code":"invalid_tool_call","message":"The Anthropic endpoint returned invalid tool arguments."}));
                            return true;
                        };
                        block["input"] = input;
                    }
                    if !self.adapter.chat {
                        if let Some(item) = self.adapter.item(&self.id, index, block) {
                            self.event(
                                out,
                                "response.output_item.done",
                                json!({"output_index":index,"item":item}),
                            );
                        }
                    }
                }
            }
            Some("message_delta") => {
                self.stop = value["delta"]["stop_reason"].clone();
                if let Some(map) = value["usage"].as_object() {
                    for (key, value) in map {
                        self.usage[key] = value.clone();
                    }
                }
            }
            Some("message_stop") => {
                let blocks: Vec<_> = self.blocks.values().map(|(b, _)| b.clone()).collect();
                let result = self
                    .adapter
                    .result(&self.id, &blocks, &self.stop, &self.usage);
                if self.adapter.chat {
                    self.chat(
                        out,
                        json!({}),
                        result["choices"][0]["finish_reason"].clone(),
                    );
                    out.push_str("data: [DONE]\n\n");
                } else {
                    let kind = if result["status"] == "incomplete" {
                        "response.incomplete"
                    } else {
                        "response.completed"
                    };
                    self.event(out, kind, json!({"response":result}));
                }
                return true;
            }
            Some("error") => {
                self.event(
                    out,
                    "error",
                    json!({"code":"api_error","message":value["error"]["message"]}),
                );
                return true;
            }
            _ => {}
        }
        false
    }
}
