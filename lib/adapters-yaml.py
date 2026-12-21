"""以现有 CI PyYAML 读取仓库 YAML，保留文本标量并拒绝歧义。"""

import json
import sys

import yaml


class WarehouseLoader(yaml.BaseLoader):
    """限制 YAML 构造能力和结构大小，以纯数据传给 Node。"""

    def __init__(self, source):
        super().__init__(source)
        self.depth = 0
        self.nodes = 0

    def compose_node(self, parent, index):
        event = self.peek_event()
        self.depth += 1
        self.nodes += 1
        if (self.depth > 16 or self.nodes > 25000 or
                isinstance(event, yaml.AliasEvent) or event.anchor or event.tag):
            raise ValueError("不支持的 YAML 结构")
        try:
            return super().compose_node(parent, index)
        finally:
            self.depth -= 1

    def construct_mapping(self, node, deep=False):
        mapping = {}
        for key_node, value_node in node.value:
            if not isinstance(key_node, yaml.ScalarNode):
                raise ValueError("YAML 键必须为文本")
            key = self.construct_object(key_node, deep=deep)
            if key == "<<" or key in mapping:
                raise ValueError("YAML 包含重复键或合并键")
            mapping[key] = self.construct_object(value_node, deep=deep)
        return mapping


def main():
    """按输入顺序传输文档，不输出解析器原始异常中的贡献者内容。"""
    try:
        docs = json.load(sys.stdin.buffer)
        parsed = [yaml.load(source, Loader=WarehouseLoader) for source in docs]
        sys.stdout.buffer.write(json.dumps(parsed, ensure_ascii=True).encode("ascii"))
    except (ValueError, yaml.YAMLError):
        sys.exit("YAML 格式或结构无效（含重复键、锚点、显式标签或多文档）")


if __name__ == "__main__":
    main()
