# 字型

遊戲內建兩個字型子集（只保留用得到的字，檔案才小），放在 `src/client/fonts/`：

| 檔案 | 來源 | 授權 |
|---|---|---|
| `party-rush-latin.woff2` | [Baloo 2](https://github.com/google/fonts/tree/main/ofl/baloo2)（`Baloo2[wght].ttf`） | SIL OFL 1.1（`src/client/fonts/OFL-Baloo2.txt`） |
| `party-rush-rounded.woff2` | [jf open 粉圓](https://github.com/justfont/open-huninn-font) v2.1（`jf-openhuninn-2.1.ttf`） | SIL OFL 1.1（`src/client/fonts/OFL-jf-openhuninn.txt`） |

兩者都改過字型名稱，因為 OFL 規定修改後的字型不能沿用保留名稱（例如 huninn）。

## 新增中文字之後

`bun run build` 會檢查 `src/` 裡用到的中文字是否都在子集裡，缺字就會停止並列出缺的字。重新產生子集：

```bash
python3 -m venv .venv-fonts && .venv-fonts/bin/pip install fonttools brotli
# 把上面兩個原始字型下載後改名成 baloo2.ttf、huninn.ttf，放在同一個資料夾
.venv-fonts/bin/python scripts/fonts/subset.py <那個資料夾>
```
