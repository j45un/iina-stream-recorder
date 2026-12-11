# Live Recorder — 开发命令
#
#   make dev        把 plugin/ 挂进 IINA（生成 dev 用的 plugin/Info.json）
#   make undev      从 IINA 移除开发软链
#   make test       语法检查 + 逻辑自测
#   make pack       打包成 build/LiveRecorder-<version>.iinaplgz（含自测门禁与包校验）
#   make pack VERSION=1.0.1   先改版本号（ghVersion 自增）再打包
#   make verify     只校验已有的包
#   make clean      清掉 build/ 与生成的 plugin/Info.json

VERSION ?=

.PHONY: dev undev test pack verify clean

dev:
	@./scripts/dev.sh link

undev:
	@./scripts/dev.sh unlink

test:
	@node --check plugin/main.js
	@node tests/simulate.js

pack:
	@./packaging/pack.sh $(VERSION)

verify:
	@./packaging/verify-package.sh $$(ls -t build/LiveRecorder-*.iinaplgz | head -1)

clean:
	@rm -rf build plugin/Info.json
	@echo "clean: removed build/ and plugin/Info.json"
