# 正式学校适配源

每所学校使用[根索引](../../../../index/root_index.yaml)登记的 `resource_folder` 作为目录名，大小写须一致。

```text
resources/
└── <resource_folder>/
    ├── adapters.yaml
    ├── dawn.json
    ├── <filename>.js
    └── fixtures/<adapter_id>/
        ├── basic.input.json
        └── basic.expected.json
```

[完整合成示例 DEMO-SCHOOL](../examples/resources/DEMO-SCHOOL/) 位于旁边的 `examples/`。[破晓适配入口](../README.md)列有各文件链接和回放命令。
