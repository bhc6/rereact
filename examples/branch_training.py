"""Independent CPU-only transfer check for repairing a single expression."""

import ast
import hashlib
import json
import os
import random
import sys
from pathlib import Path

SEED = 93051
TRAIN = ("upper", "strip", "lower", "title")
TEST = ("rstrip", "lstrip", "swapcase", "capitalize")
SAMPLES = (" aBc De ", " oNe tWO  ", "  hI z ", " xyZ Ab ")
CHECKS = ("  foo ", "XYZ", "", "hi THere!", "\tSOME thing\n")


def cases(methods, names):
    for number, variable in enumerate(names):
        for index, method in enumerate(methods):
            sample = SAMPLES[(index + number) % len(SAMPLES)]
            expected = getattr(sample, method)()
            prompt = ("Repair the Python expression __HOLE__. Return only the expression.\n"
                      f"def convert({variable}):\n    return __HOLE__\n"
                      f"The previous expression {variable} failed: convert({sample!r}) should return {expected!r}.")
            yield prompt, variable, method


def correct(reply, variable, method):
    try:
        node = ast.parse(reply.strip(), mode="eval").body
    except (SyntaxError, ValueError):
        return False
    if not (isinstance(node, ast.Call) and not node.args and not node.keywords
            and isinstance(node.func, ast.Attribute) and node.func.attr in TRAIN + TEST
            and isinstance(node.func.value, ast.Name) and node.func.value.id == variable):
        return False
    return all(getattr(value, node.func.attr)() == getattr(value, method)() for value in CHECKS)


def run(base, out):
    os.environ["CUDA_VISIBLE_DEVICES"] = ""
    os.environ["HF_HUB_OFFLINE"] = "1"
    import peft
    import torch
    import transformers

    out.mkdir()
    torch.set_num_threads(2)
    torch.manual_seed(SEED)
    training = list(cases(TRAIN, ("word", "part", "line", "label", "field", "token")))
    random.Random(SEED).shuffle(training)
    test = list(cases(TEST, ("phrase", "data", "item", "message")))

    def save(name, data):
        raw = json.dumps(data, indent=2).encode()
        with (out / name).open("xb") as stream:
            stream.write(raw)
        return hashlib.sha256(raw).hexdigest()

    with (base / "model.safetensors").open("rb") as stream:
        weights = hashlib.file_digest(stream, "sha256").hexdigest()
    registration = save("registration.json", dict(script=hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
                        weights=weights, seed=SEED, train=training, prompts=[prompt for prompt, *_ in test],
                        torch=torch.__version__, transformers=transformers.__version__, peft=peft.__version__))
    tokenizer = transformers.AutoTokenizer.from_pretrained(base, local_files_only=True, padding_side="left")
    model = transformers.AutoModelForCausalLM.from_pretrained(base, local_files_only=True, dtype=torch.float32)
    model = peft.get_peft_model(model, peft.LoraConfig(r=4, lora_alpha=8, target_modules=["q_proj", "v_proj"],
                                layers_to_transform=[26, 27], task_type="CAUSAL_LM"))

    def render(prompt):
        return tokenizer.apply_chat_template([{"role": "user", "content": prompt}], tokenize=False,
                                             add_generation_prompt=True, enable_thinking=False)

    @torch.inference_mode()
    def predict():
        model.eval()
        inputs = tokenizer([render(prompt) for prompt, *_ in test], return_tensors="pt", padding=True,
                           add_special_tokens=False)
        result = model.generate(**inputs, do_sample=False, max_new_tokens=24, pad_token_id=tokenizer.pad_token_id)
        return tokenizer.batch_decode(result[:, inputs.input_ids.shape[1]:], skip_special_tokens=True)

    with model.disable_adapter():
        before = predict()
    optimizer = torch.optim.AdamW((param for param in model.parameters() if param.requires_grad), lr=0.001)
    model.train()
    for prompt, variable, method in training:
        prefix = tokenizer.encode(render(prompt), add_special_tokens=False)
        suffix = tokenizer.encode(f"{variable}.{method}()", add_special_tokens=False) + [tokenizer.eos_token_id]
        optimizer.zero_grad()
        loss = model(torch.tensor([prefix + suffix]), labels=torch.tensor([[-100] * len(prefix) + suffix]),
                     use_cache=False).loss
        loss.backward()
        optimizer.step()
    model.save_pretrained(out / "adapter")
    predictions = save("predictions.json", {"base": before, "adapter": predict()})
    save("seal.json", dict(registration=registration, predictions=predictions))
    report = {arm: [correct(reply, variable, method) for reply, (_, variable, method)
                    in zip(replies, test, strict=True)]
              for arm, replies in json.loads((out / "predictions.json").read_bytes()).items()}
    save("report.json", report)
    print({arm: sum(flags) for arm, flags in report.items()})


if __name__ == "__main__":
    run(Path(sys.argv[1]), Path(sys.argv[2]))
