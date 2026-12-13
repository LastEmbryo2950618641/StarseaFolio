import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, expect, it } from "vitest"
import { BackendContainer } from "../src/bootstrap/container.js"
import { FakeAiModelAdapter } from "../src/infrastructure/models/fake-ai-model-adapter.js"
import { NodeWorkspaceSnapshotAdapter } from "../src/infrastructure/filesystem/node-workspace-snapshot-adapter.js"

const roots: string[] = []
const containers: BackendContainer[] = []
const promptPackageRoot = fileURLToPath(new URL("../../../common/packages/prompt-contracts/", import.meta.url))
afterEach(async () => {
  for (const container of containers.splice(0)) await container.close()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

it("shares bundled presets, edits, imports and deletions across projects and restarts", async () => {
  const root = await mkdtemp(join(tmpdir(), "worldseed-shared-"))
  roots.push(root)
  const options = { applicationDataRoot: join(root, "data"), promptPackageRoot, model: new FakeAiModelAdapter() }
  const container = await BackendContainer.open(options)
  containers.push(container)
  const a = join(root, "a")
  const b = join(root, "b")
  await container.createProject({ projectId: "11111111-1111-4111-8111-111111111111", displayName: "A", workspaceRootRef: a })
  await container.createProject({ projectId: "22222222-2222-4222-8222-222222222222", displayName: "B", workspaceRootRef: b })
  const path = "表现输出/笔风规则/仙侠.md"
  expect(await container.workspace.readMarkdown(a, path)).toContain("古典书面叙事")
  const report = await container.workspace.validate(b)
  expect(report.issues).toEqual([])
  const proseFiles = report.inventory.filter((entry) => entry.kind === "file" && entry.path.startsWith("表现输出/笔风规则/"))
  expect(proseFiles).toHaveLength(64)
  const storyTelling = "表现输出/笔风规则/章回说书体.md"
  expect(proseFiles.some((entry) => entry.path === storyTelling)).toBe(true)
  expect(await container.workspace.readMarkdown(a, storyTelling))
    .toMatch(/^# 章回说书体\r?\n\r?\n\*\*适用标签：\*\* 章回体、说书、神魔/u)
  for (const [name, ids] of [
    ["游戏异界", ["wenku8-384", "wenku8-551", "wenku8-550", "wenku8-2893", "wenku8-3660"]],
    ["多声部群像", ["wenku8-966", "wenku8-478", "wenku8-2231", "wenku8-3492"]],
    ["悬疑恐怖", ["wenku8-1582", "wenku8-665", "wenku8-1279", "wenku8-976", "wenku8-1430", "wenku8-1692", "wenku8-4326", "wenku8-1693", "wenku8-158"]],
    ["青春校园", ["wenku8-787", "wenku8-936", "wenku8-3362", "wenku8-1537", "wenku8-1216", "ciweimao-100000033", "wenku8-3823", "wenku8-2784", "wenku8-1736"]],
    ["轻小说", ["wenku8-2238", "wenku8-2980", "wenku8-1020", "wenku8-606", "wenku8-593", "wenku8-379", "wenku8-4531", "wenku8-4223", "wenku8-4190", "wenku8-2501", "wenku8-1828", "wenku8-531", "wenku8-3048", "wenku8-2963", "wenku8-3227", "wenku8-3658", "wenku8-2000"]],
    ["食味叙事", ["wenku8-4441", "wenku8-2997", "wenku8-3599", "wenku8-4489", "wenku8-2417", "wenku8-2643", "wenku8-612", "wenku8-2958"]],
    ["排演叙事", ["wenku8-2785", "wenku8-4052", "wenku8-3747", "wenku8-2234", "wenku8-2332"]],
    ["故事内文书体", ["wenku8-3932", "ciweimao-100000013", "wenku8-1081", "wenku8-2903", "wenku8-2671", "wenku8-2318", "wenku8-1957", "wenku8-2038"]],
    ["动物感知视角", ["wenku8-3725", "wenku8-1636"]],
    ["机甲", ["wenku8-324", "wenku8-681", "wenku8-617", "wenku8-1541"]],
    ["陌生化视角", ["wenku8-2712", "wenku8-4203", "wenku8-3360"]],
    ["科幻星际", ["wenku8-4468", "wenku8-579"]],
    ["公开接话体", ["wenku8-3627", "wenku8-4161", "wenku8-549"]],
    ["回望自叙", ["wenku8-750", "wenku8-815", "wenku8-1154", "wenku8-3541"]],
    ["侦探推理", ["wenku8-3955", "wenku8-1496", "wenku8-890", "wenku8-1880", "wenku8-1302"]],
    ["严肃文学", ["wenku8-2541", "wenku8-3936", "wenku8-2451", "wenku8-1735", "wenku8-4118", "wenku8-331", "wenku8-1705", "wenku8-2058", "wenku8-1440", "wenku8-3839", "wenku8-3188", "wenku8-4440"]],
    ["商战职场", ["wenku8-5", "wenku8-4394", "wenku8-2473", "wenku8-2347", "wenku8-3086", "wenku8-4333", "wenku8-4245", "wenku8-774", "wenku8-153"]],
    ["体育竞技", ["wenku8-4206", "wenku8-551", "wenku8-2112", "wenku8-2147", "wenku8-3526", "wenku8-2698", "wenku8-3619", "wenku8-3876", "wenku8-777"]],
    ["言情", ["wenku8-3144", "wenku8-4278", "wenku8-2972", "wenku8-4383", "wenku8-3747", "wenku8-3167", "wenku8-3298", "wenku8-2628"]],
    ["史诗奇幻", ["wenku8-4525", "wenku8-3198"]],
    ["假设推演体", ["wenku8-299", "wenku8-763", "wenku8-2225"]],
  ] as const) {
    const rulePath = `表现输出/笔风规则/${name}.md`
    expect(proseFiles.some((entry) => entry.path === rulePath)).toBe(true)
    const markdown = (await container.workspace.readMarkdown(a, rulePath)).replace(/\r\n/g, "\n")
    expect(markdown).toMatch(new RegExp(`^# ${name}\\n\\n\\*\\*适用标签：\\*\\* [^\\n]+\\n\\n\\*\\*描述：\\*\\* [^\\n]+`, "u"))
    const [prose, commands] = markdown.split("## 文库命令")
    expect(prose).toContain("## Niko 正文样本与适用边界")
    for (const id of ids) {
      expect(prose).toContain(`\`${id}\``)
      expect(commands).toContain(`nikowenku-archive info ${id} --json --site https://nikoniko.cn/nikowenku-archive/`)
      expect(commands).toContain(`nikowenku-archive download ${id} --output ./${id}.txt --json --site https://nikoniko.cn/nikowenku-archive/`)
    }
  }
  // Fixed human-reviewed changes in batches 12–13, independent of the generated catalogue.
  const evidence12: Record<string, number[]> = {
    商战职场: [3905, 3992, 2914, 2064, 2280, 1919], 种田: [3101], 轻小说: [2137, 3383, 4207],
    陌生化视角: [2143, 4485, 4427], 故事内文书体: [176, 3565], 青春校园: [2829, 3833],
    军事战争: [2562, 1627], 多声部群像: [3721], 试作叙事: [4514], 严肃文学: [578, 3713],
  }
  const evidence13: Record<string, number[]> = {
    史诗奇幻: [2207], 种田: [3433], 轻小说: [133, 2303], 架空历史: [2104, 3880], 游戏异界: [1249, 2783],
    商战职场: [1974, 2595, 3742, 3617], 侦探推理: [2522, 3268], 青春校园: [3812], 军事战争: [2836],
    陌生化视角: [4100, 1435, 2841], 假设推演体: [3958], 试作叙事: [2853], 严肃文学: [3328], 多声部群像: [3732],
  }
  const evidence14: Record<string, number[]> = {
    陌生化视角: [4259], 声景叙事: [194, 315, 3860], 史诗奇幻: [2966, 4165], 商战职场: [3130, 1715], 轻小说: [1684],
    故事内文书体: [1167, 1416, 726], 末世: [3357], 青春校园: [360, 3761, 2494], 公开接话体: [2334, 605],
    多声部群像: [2242], 侦探推理: [3279], 悬疑恐怖: [145], 行旅叙事: [3310],
  }
  const evidence15: Record<string, number[]> = {
    多声部群像: [372, 105], 悬疑恐怖: [664], 故事内文书体: [423], 严肃文学: [3330], 动物感知视角: [2097, 2711],
    末世: [1881, 2743], 青春校园: [3787], 架空历史: [135], 侦探推理: [2909], 行旅叙事: [2965],
    轻小说: [121, 4355], 商战职场: [1791], 回望自叙: [2151, 1827], 游戏异界: [2730], 声景叙事: [361, 3384],
  }
  const evidence16: Record<string, number[]> = {
    读者先知: [3317, 3431, 1578], 多声部群像: [884, 3068], 严肃文学: [4476], 青春校园: [2866, 1037, 456, 1807],
    商战职场: [2664, 2814, 2503], 声景叙事: [2328], 回望自叙: [3750, 3135], 史诗奇幻: [2287], 轻小说: [4018, 3128], 故事内文书体: [2773],
  }
  const evidence17: Record<string, number[]> = {
    轻小说: [2470, 2728], 故事内文书体: [3843, 3791], 史诗奇幻: [1956, 1497], 日式异界: [2961, 2651, 2471],
    悬疑恐怖: [855], 机甲: [4215], 商战职场: [1769], 回望自叙: [186, 2277], 多声部群像: [1572], 游戏异界: [2659],
    声景叙事: [18], 读者先知: [175], 严肃文学: [4506], 试作叙事: [4091], 青春校园: [3106], 食味叙事: [3563], 言情: [3461],
  }
  const evidence18: Record<string, number[]> = {
    身体校准: [25, 3406, 120], 商战职场: [387, 151], 体育竞技: [2810], 读者先知: [2495], 多声部群像: [2102, 2668],
    轻小说: [3019], 声景叙事: [1930], 都市异能: [3105, 1353, 662], 假设推演体: [987], 故事内文书体: [143],
    青春校园: [604], 章回说书体: [990], 食味叙事: [1740], 行旅叙事: [1296], 悬疑恐怖: [4316],
  }
  const evidence19: Record<string, number[]> = {
    灵异民俗: [3518, 514], 军事战争: [147, 1806, 944], 侦探推理: [309], 回望自叙: [3176], 声景叙事: [4290, 4359],
    轻小说: [682, 110], 公开接话体: [1000], 青春校园: [438], 都市异能: [3355], 严肃文学: [2096, 671],
    假设推演体: [1682], 赛博朋克: [115], 章回说书体: [403], 行旅叙事: [1675],
  }
  const evidence20: Record<string, number[]> = {
    青春校园: [3429], 悬疑恐怖: [1653], 假设推演体: [2984, 3633], 回望自叙: [4530], 侦探推理: [1432, 4254],
    严肃文学: [3361, 2037], 读者先知: [3290], 故事内文书体: [1606, 3124], 声景叙事: [2557, 2006, 552],
    游戏异界: [4167], 机甲: [1331], 商战职场: [3929], 公开接话体: [4388], 规则怪谈: [3022], 都市异能: [430],
  }
  const evidence21: Record<string, number[]> = {
    声景叙事: [1004, 2901], 灵异民俗: [4145], 青春校园: [1820, 3579], 多声部群像: [3877, 3891],
    回望自叙: [3456, 1893], 复沓变义: [926, 3837], 现代魔法: [3506, 1433], 故事内文书体: [1855],
    悬疑恐怖: [4300], 陌生化视角: [4029], 公开接话体: [751], 规则怪谈: [1191], 严肃文学: [1009],
    行旅叙事: [957], 商战职场: [765], 言情: [4415],
  }
  const evidence22: Record<string, number[]> = {
    中世纪: [591], 青春校园: [2015], 轻小说: [4500], 日式异界: [3334], 食味叙事: [4238, 2825, 4280],
    悬疑恐怖: [508, 2018, 3548], 商战职场: [3270], 读者先知: [2713, 1414], 回望自叙: [1047], 严肃文学: [441],
    假设推演体: [1115], 身体校准: [1255, 3392], 多声部群像: [1786], 复沓变义: [371], 故事内文书体: [1599],
  }
  const evidence23: Record<string, number[]> = {
    多声部群像: [1495, 882], 复沓变义: [2208], 悬疑恐怖: [4230, 853], 问答易手: [459, 3904],
    假设推演体: [3507, 4286], 陌生化视角: [262], 回望自叙: [3512, 2073, 2766], 故事内文书体: [3267],
    声景叙事: [732], 严肃文学: [2044], 读者先知: [1920], 灵异民俗: [1168], 青春校园: [761],
  }
  const evidence24: Record<string, number[]> = {
    体育竞技: [1949], 轻小说: [1993, 3099], 严肃文学: [4274], 商战职场: [2816], 多声部群像: [4210, 972],
    复沓变义: [2111, 1119, 2824], 青春校园: [440, 2527], 公开接话体: [4288], 偏心清单: [1647, 1490],
    声景叙事: [4266], 陌生化视角: [3354], 科幻星际: [2678], 日式异界: [2365], 悬疑恐怖: [2585], 游戏异界: [4298], 读者先知: [2975],
  }
  const evidence25: Record<string, number[]> = {
    史诗奇幻: [2786], 故事内文书体: [596, 4504], 公开接话体: [2552, 923], 读者先知: [307], 架空历史: [4461],
    声景叙事: [4042], 青春校园: [3504], 灵异民俗: [4396], 严肃文学: [2677, 2134], 回望自叙: [3903],
    身体校准: [390, 3486], 行旅叙事: [4080], 现代魔法: [2919], 多声部群像: [776], 侦探推理: [3842], 悬疑恐怖: [2180],
  }
  const evidence26: Record<string, number[]> = {
    日式异界: [2884, 2331], 食味叙事: [3244, 2059], 故人辨认: [1908, 2990], 轻小说: [3059], 言情: [3794, 2489],
    严肃文学: [4243], 故事内文书体: [1743, 1911], 公开接话体: [4176, 1877], 身体校准: [581], 问答易手: [1308],
    声景叙事: [1753], 回望自叙: [574], 读者先知: [1952, 3574],
  }
  const evidence27: Record<string, number[]> = {
    章回说书体: [2455], 侦探推理: [439], 问答易手: [1655, 1990], 身体校准: [3202], 故事内文书体: [1025],
    公开接话体: [2292, 863, 36], 史诗奇幻: [4202], 多声部群像: [2211, 1673, 4181], 言情: [3312], 轻小说: [1565],
    读者先知: [3078, 3590], 体育竞技: [44, 4174], 青春校园: [1251], 声景叙事: [2374, 203],
  }
  const evidence28: Record<string, number[]> = {
    读者先知: [2217, 87], 公开接话体: [871, 4198], 轻小说: [997, 4439, 3215], 食味叙事: [1548], 游戏异界: [1656],
    故事内文书体: [1812, 4437], 所指未定: [1385, 4398], 日式异界: [2663, 3459], 言情: [284], 回望自叙: [4521],
    问答易手: [2077], 商战职场: [4490, 3838], 身体校准: [3948],
  }
  const evidence29: Record<string, number[]> = {
    日式异界: [4250], 食味叙事: [4200, 2205, 1734, 1903], 试作叙事: [2275], 侦探推理: [4061, 4233], 读者先知: [2516],
    轻小说: [3592, 1873, 2095], 游戏异界: [2564, 4332], 商战职场: [2999, 3418, 2847], 动物感知视角: [4421],
    问答易手: [1994], 故事内文书体: [2199], 多声部群像: [2721, 3316], 假设推演体: [2402],
  }
  const evidence30: Record<string, number[]> = {
    自辩露底: [1951, 982], 侦探推理: [3281], 公开接话体: [2986], 严肃文学: [3655, 2726, 2578], 轻小说: [4006, 2142, 53],
    假设推演体: [1231, 3285], 故事内文书体: [1093], 青春校园: [2510, 688, 3332], 回望自叙: [1101, 1443], 悬疑恐怖: [3678],
    商战职场: [3754], 声景叙事: [1041],
  }
  const evidence31: Record<string, number[]> = {
    悬疑恐怖: [3114, 587], 声景叙事: [3766, 1421, 4363], 行旅叙事: [1338], 问答易手: [4378], 假设推演体: [496, 4096],
    商战职场: [2220], 严肃文学: [4271, 685], 故事内文书体: [2894, 3199, 2397, 3438], 自辩露底: [4345], 回望自叙: [2054],
    轻小说: [3912, 532], 读者先知: [2692], 陌生化视角: [3453], 赛博朋克: [3107],
  }
  const evidence32: Record<string, number[]> = {
    问答易手: [3464], 假设推演体: [3467, 254, 2699], 回望自叙: [1868], 悬疑恐怖: [1944, 668], 行旅叙事: [4069],
    日式异界: [2865], 多声部群像: [924, 1534], 轻小说: [1301], 商战职场: [2107, 3988, 1942], 青春校园: [1843, 1341],
    故事内文书体: [3768], 声景叙事: [1192], 游戏异界: [1689], 食味叙事: [2863],
  }
  const evidence33: Record<string, number[]> = {
    章回说书体: [1269], 当场改词: [1080, 368], 悬疑恐怖: [4264, 1511], 轻小说: [2559], 陌生化视角: [3282, 3488],
    声景叙事: [1273], 商战职场: [1383], 问答易手: [347], 现代魔法: [317], 侦探推理: [1977], 青春校园: [4459],
    行旅叙事: [1208, 3817, 278], 末世: [2685, 413], 严肃文学: [2311], 食味叙事: [2065, 3411, 2558], 言情: [3483],
  }
  const evidence34: Record<string, number[]> = {
    轻小说: [3720, 2823, 833, 865], 末世: [2431, 4058], 行旅叙事: [350, 1027], 故事内文书体: [1126], 科幻星际: [1894, 784],
    机甲: [4508], 声景叙事: [4481], 公开接话体: [839], 军事战争: [735], 读者先知: [864], 严肃文学: [834, 3699], 多声部群像: [760, 868],
  }
  const evidence35: Record<string, number[]> = {
    言情: [869, 4159], 声景叙事: [4483, 782], 科幻星际: [783], 故事内文书体: [1366, 1314, 2638], 公开接话体: [781, 2120],
    机甲: [835, 779], 行旅叙事: [1836], 回望自叙: [2383], 轻小说: [3885, 2122], 严肃文学: [3628], 食味叙事: [1148],
    当场改词: [3154], 身体校准: [4107], 多声部群像: [3644], 故人辨认: [907],
  }
  const evidence36: Record<string, number[]> = {
    照故事猜人: [3032, 4125, 2898], 陌生化视角: [1726, 386], 轻小说: [3568], 商战职场: [4048], 青春校园: [2930, 2967],
    声景叙事: [4282, 163], 当场改词: [4027], 故事内文书体: [4428], 身体校准: [3913, 4205], 假设推演体: [3582],
    复沓变义: [3385, 2757], 公开接话体: [3718], 偏心清单: [3748],
  }
  const evidence37: Record<string, number[]> = {
    多声部群像: [2191, 3810], 身体校准: [2695, 4033], 读者先知: [1358], 食味叙事: [4124], 轻小说: [134, 3164, 3442],
    悬疑恐怖: [3848], 公开接话体: [2550], 陌生化视角: [3943], 行旅叙事: [4287], 故人辨认: [1524], 言情: [3090],
    假设推演体: [3630], 声景叙事: [79, 4344], 青春校园: [1011, 3864], 现代魔法: [13], 问答易手: [3869],
  }
  const evidence38: Record<string, number[]> = {
    行旅叙事: [616, 500], 言情: [358, 4034], 声景叙事: [437], 科幻星际: [260], 陌生化视角: [270], 当场改词: [338],
    故事内文书体: [237, 911, 2528, 2572, 2155, 996], 商战职场: [1285, 3481, 1031], 侦探推理: [875, 3185], 日式异界: [2247], 严肃文学: [800],
  }
  const evidence39: Record<string, number[]> = {
    轻小说: [1950, 3149], 食味叙事: [3688], 故事内文书体: [3194, 2826, 960, 306, 1102], 故人辨认: [312, 4376], 声景叙事: [599],
    多声部群像: [2696, 192], 言情: [4268, 1267], 侦探推理: [3004], 商战职场: [3359], 所指未定: [2652], 严肃文学: [925], 游戏异界: [2019], 陌生化视角: [4093],
  }
  const evidence40: Record<string, number[]> = {
    故人辨认: [1493], 陌生化视角: [2970], 侦探推理: [46], 轻小说: [1482, 3689], 回望自叙: [4102], 多声部群像: [3777, 3219],
    行旅叙事: [2661, 2004], 声景叙事: [4256], 青春校园: [231], 游戏异界: [4055], 读者先知: [2971, 2615], 故事内文书体: [1792, 2892],
    照故事猜人: [4519], 日式异界: [2768], 身体校准: [2537], 严肃文学: [2099], 军事战争: [3712],
  }
  const evidence41: Record<string, number[]> = {
    公开接话体: [4423], 读者先知: [4295], 声景叙事: [1012, 3238, 632], 严肃文学: [3414, 4312], 言情: [3074], 商战职场: [3540, 2988],
    日式异界: [3801], 故人辨认: [3509], 照故事猜人: [2910], 轻小说: [563, 3243], 故事内文书体: [3410, 377], 青春校园: [3882],
    所指未定: [4152], 排演叙事: [752, 4009], 复沓变义: [3503],
  }
  const evidence42: Record<string, number[]> = {
    商战职场: [2360, 3516], 多声部群像: [1999, 704], 排演叙事: [1475, 3915, 406], 故事内文书体: [3058, 1303], 青春校园: [4002, 1294, 4094],
    声景叙事: [1797, 4470], 读者先知: [1670], 轻小说: [3671, 275], 公开接话体: [273], 复沓变义: [271], 严肃文学: [4039], 行旅叙事: [1780],
  }
  const evidence43: Record<string, number[]> = {
    排演叙事: [1701, 1802, 3824], 故事内文书体: [1679, 2583, 4260, 3552], 严肃文学: [3299, 3396], 声景叙事: [1127],
    侦探推理: [3113, 1982], 故人辨认: [1975], 照故事猜人: [1923], 青春校园: [3189], 问答易手: [1571],
    复沓变义: [3098, 3772], 读者先知: [1566], 多声部群像: [3001, 2789],
  }
  const evidence44: Record<string, number[]> = {
    轻小说: [2490, 771, 2023], 行旅叙事: [461, 3827], 声景叙事: [822, 2755, 2016], 严肃文学: [3490], 食味叙事: [995],
    青春校园: [74, 3781, 3455, 2993], 当场改词: [3528], 故事内文书体: [1233, 476], 问答易手: [1327],
    所指未定: [1768], 商战职场: [1099], 悬疑恐怖: [1137],
  }
  const evidence45: Record<string, number[]> = {
    声景叙事: [4047, 3840], 游戏异界: [1730], 故事内文书体: [1576, 1530, 4322, 3174], 轻小说: [1288], 回望自叙: [1485],
    食味叙事: [1716, 1502, 3934], 假设推演体: [1924], 严肃文学: [3214, 1123], 所指未定: [1286], 问答易手: [3262, 4399],
    商战职场: [2426, 3935], 行旅叙事: [1550], 言情: [3187], 读者先知: [1658],
  }
  const evidence46: Record<string, number[]> = {
    行旅叙事: [3347], 商战职场: [3551], 食味叙事: [4239, 3675, 2985], 陌生化视角: [1717, 2634],
    故事内文书体: [4173, 4475, 3378, 3868, 71, 2353], 偏心清单: [3902], 复沓变义: [4342], 严肃文学: [4267],
    青春校园: [72, 422], 声景叙事: [2395, 4395], 回望自叙: [4389], 动物感知视角: [3971],
  }
  const evidence47: Record<string, number[]> = {
    复沓变义: [3690], 言情: [3023], 声景叙事: [1785], 侦探推理: [3197, 1498], 问答易手: [4028, 3889],
    商战职场: [2809, 1895], 故事内文书体: [974, 3949], 轻小说: [1029, 3647], 所指未定: [1336],
    严肃文学: [3366, 4019], 食味叙事: [3852, 3415], 悬疑恐怖: [1347], 日式异界: [1943, 2724], 偏心清单: [4179],
  }
  const evidence48: Record<string, number[]> = {
    食味叙事: [2820, 4375], 故事内文书体: [2467, 2672, 2625], 行旅叙事: [3050, 2118], 回望自叙: [3709], 轻小说: [2407],
    青春校园: [2803, 4169], 陌生化视角: [2362, 2819], 日式异界: [2441, 3377, 2857], 商战职场: [2649, 2926],
    读者先知: [2780], 多声部群像: [1519],
  }
  const evidence49: Record<string, number[]> = {
    游戏异界: [1787, 2370], 架空历史: [2934], 声景叙事: [2066], 故事内文书体: [3417, 2003, 3054], 商战职场: [2992, 2188, 4448],
    食味叙事: [3028, 1853], 自辩露底: [2912], 复沓变义: [2899], 行旅叙事: [1904, 3706], 陌生化视角: [2551],
    问答易手: [2361], 当场改词: [2843, 3475], 侦探推理: [2604], 轻小说: [3095],
  }
  const evidence50: Record<string, number[]> = {
    多声部群像: [1054, 3685, 2987], 假设推演体: [2561], 商战职场: [3163, 2017, 1724], 声景叙事: [1621, 1360],
    青春校园: [2216, 2051, 4518], 行旅叙事: [3635], 科幻星际: [4133], 侦探推理: [67], 排演叙事: [2405],
    故事内文书体: [1659, 1340], 回望自叙: [1641], 都市异能: [3246], 末世: [2322],
  }
  const evidence51: Record<string, number[]> = {
    声景叙事: [1777, 2177, 4211, 4217], 多声部群像: [4108, 2839], 故事内文书体: [1539, 699, 2307, 2379, 4222],
    食味叙事: [2486, 1516], 当场改词: [3804], 陌生化视角: [218, 4311, 4225], 轻小说: [3435], 读者先知: [4177],
    行旅叙事: [4231], 商战职场: [4183], 言情: [4228],
  }
  const evidence52: Record<string, number[]> = {
    多声部群像: [4178], 商战职场: [4195, 669], 青春校园: [2704, 3136, 4357], 故事内文书体: [424, 2012, 2316, 1218, 3273],
    侦探推理: [748, 3451], 自辩露底: [3306], 行旅叙事: [1946], 严肃文学: [2454], 声景叙事: [3999],
    悬疑恐怖: [3457], 轻小说: [2722], 身体校准: [460], 所指未定: [3217],
  }
  const evidence53: Record<string, number[]> = {
    商战职场: [2621], 赛博朋克: [2950], 故事内文书体: [2206, 2862, 400, 2301], 声景叙事: [123, 2063, 684, 725],
    侦探推理: [4393, 2416], 公开接话体: [1038], 食味叙事: [736, 3151, 1897, 4126], 行旅叙事: [2907], 严肃文学: [639, 3307],
    偏心清单: [3337], 读者先知: [530], 青春校园: [3284],
  }
  const evidence54: Record<string, number[]> = {
    商战职场: [1449, 2338, 3331, 602], 声景叙事: [4392, 1702], 所指未定: [3322], 故事内文书体: [1973, 4528, 1153],
    青春校园: [4339, 4419, 3297], 陌生化视角: [1879], 偏心清单: [2802], 行旅叙事: [411], 严肃文学: [4320],
    食味叙事: [3556], 回望自叙: [3760], 侦探推理: [1686, 3255],
  }
  const evidence55: Record<string, number[]> = {
    声景叙事: [3302, 2538, 2747, 1613, 4172], 多声部群像: [1969], 食味叙事: [1847, 2483], 严肃文学: [2184, 1979],
    故事内文书体: [1848, 4164, 66], 商战职场: [2458], 侦探推理: [1728, 4356], 所指未定: [3466, 1141],
    行旅叙事: [4307, 813], 偏心清单: [4406], 公开接话体: [3553],
  }
  const evidence56: Record<string, number[]> = {
    商战职场: [2140, 2443], 严肃文学: [572, 63], 陌生化视角: [4296, 2428], 食味叙事: [4151, 2350], 青春校园: [369, 3305, 4390],
    言情: [2623, 1712], 故事内文书体: [2452, 2956, 1960], 多声部群像: [4090], 问答易手: [1918], 复沓变义: [4408],
    身体校准: [2472], 种田: [2434], 声景叙事: [3595],
  }
  const evidence57: Record<string, number[]> = {
    陌生化视角: [2340, 1866], 故事内文书体: [939, 2781], 声景叙事: [3616, 4157, 2923, 3254, 4246], 青春校园: [1377, 3195],
    种田: [2570], 食味叙事: [2201, 2283], 侦探推理: [2033], 读者先知: [2187], 复沓变义: [1529, 4113], 排演叙事: [3779],
    公开接话体: [3818], 轻小说: [4067],
  }
  const evidence58: Record<string, number[]> = {
    商战职场: [1429, 4445, 1423, 3970], 所指未定: [4495, 3277], 食味叙事: [3093, 3056], 故事内文书体: [1932, 2515],
    侦探推理: [4289, 3696, 4235], 读者先知: [408, 4331], 行旅叙事: [4482], 陌生化视角: [3192, 2244], 问答易手: [1708],
    当场改词: [4141], 声景叙事: [3434], 回望自叙: [4417],
  }
  const evidence59: Record<string, number[]> = {
    故事内文书体: [4022, 3922, 1078, 3024, 3033, 2256, 3601, 4325], 问答易手: [4434], 行旅叙事: [3640, 913, 1229],
    食味叙事: [3836, 1945, 3729], 轻小说: [1363], 游戏异界: [3596], 商战职场: [3104, 3916], 声景叙事: [3800, 1032], 当场改词: [2255],
  }
  const evidence60: Record<string, number[]> = {
    故事内文书体: [1460, 81, 4308, 3443, 3085], 商战职场: [405], 陌生化视角: [3735, 3147], 行旅叙事: [4098, 857, 2081],
    问答易手: [2464, 906], 声景叙事: [1518, 2952], 食味叙事: [2293, 3448], 侦探推理: [589], 身体校准: [3419], 复沓变义: [4348], 读者先知: [2446],
  }
  const evidence61: Record<string, number[]> = {
    陌生化视角: [2236], 行旅叙事: [2514], 商战职场: [1748, 4056, 3025, 1538, 793], 食味叙事: [1581, 2391, 1915], 排演叙事: [3665],
    故事内文书体: [1106, 4144, 3137, 1388, 3515], 回望自叙: [1794], 问答易手: [3206], 声景叙事: [2895, 353], 所指未定: [577],
  }
  const evidence62: Record<string, number[]> = {
    食味叙事: [3375, 3070], 故事内文书体: [1912, 1553, 742], 悬疑恐怖: [2854], 所指未定: [2036], 行旅叙事: [554], 声景叙事: [2707],
    读者先知: [788], 侦探推理: [566], 复沓变义: [34, 216], 当场改词: [1521], 商战职场: [26, 3500], 身体校准: [4277],
  }
  const evidence63: Record<string, number[]> = {
    当场改词: [3613], 声景叙事: [4471, 2737], 陌生化视角: [2056], 排演叙事: [1947], 食味叙事: [446, 3123, 2533], 故事内文书体: [1462, 1173],
    复沓变义: [845, 3057], 商战职场: [3959], 问答易手: [1551], 侦探推理: [1205], 偏心清单: [3767], 读者先知: [3865],
  }
  const evidence64: Record<string, number[]> = {
    声景叙事: [2364, 189, 2002], 故事内文书体: [3494, 22, 1623], 当场改词: [3911], 行旅叙事: [2240], 复沓变义: [1295, 1491, 1815],
    商战职场: [1194], 侦探推理: [1842], 自辩露底: [4337], 游戏异界: [1663], 问答易手: [167], 读者先知: [1849], 食味叙事: [1042, 1291, 1555],
  }
  const evidence65: Record<string, number[]> = {
    行旅叙事: [2114], 食味叙事: [3220, 1995, 1660], 悬疑恐怖: [3240, 4227, 1522], 陌生化视角: [4184], 复沓变义: [3908], 声景叙事: [1213, 955, 1886],
    所指未定: [1680], 自辩露底: [497], 当场改词: [1253, 404, 1344], 机甲: [746], 公开接话体: [3682], 侦探推理: [3193], 排演叙事: [477], 故事内文书体: [1150],
  }
  const evidence66: Record<string, number[]> = {
    回望自叙: [3505, 2163], 日式异界: [2753], 游戏异界: [1757], 商战职场: [1391], 故事内文书体: [1472, 354, 3224], 当场改词: [2911, 1664, 3710],
    食味叙事: [973], 读者先知: [3374], 偏心清单: [2221], 照故事猜人: [3798], 陌生化视角: [1813], 身体校准: [1618], 假设推演体: [1180], 所指未定: [3535], 声景叙事: [389], 复沓变义: [98],
  }
  const evidence67: Record<string, number[]> = {
    故事内文书体: [1948, 1316], 轻小说: [629, 1906], 现代魔法: [1439, 1669], 问答易手: [959], 声景叙事: [3142, 943, 722],
    排演叙事: [3326], 复沓变义: [1523, 3160, 3064], 当场改词: [1756, 1006], 食味叙事: [1382], 身体校准: [2913],
    偏心清单: [753], 商战职场: [2890], 回望自叙: [3092],
  }
  const controls67 = [["身体校准", 1335], ["试作叙事", 3489], ["照故事猜人", 4086], ["现代魔法", 1531]] as const
  const evidence68: Record<string, number[]> = {
    青春校园: [1683, 3716], 食味叙事: [4310], 故事内文书体: [3250, 3210], 假设推演体: [3585, 2945], 自辩露底: [3998],
    轻小说: [2905, 401], 回望自叙: [4273], 声景叙事: [2818, 1845], 所指未定: [4083], 当场改词: [2689], 读者先知: [3639],
    身体校准: [452], 商战职场: [4501], 体育竞技: [2855], 陌生化视角: [3249], 侦探推理: [3089], 复沓变义: [4384],
  }
  const controls68 = [["假设推演体", 4170], ["商战职场", 1601], ["试作叙事", 915], ["自辩露底", 1966]] as const
  const evidence69: Record<string, number[]> = {
    复沓变义: [806], 所指未定: [2300, 1643], 故事内文书体: [4026, 301, 3755], 身体校准: [4005], 自辩露底: [4362],
    悬疑恐怖: [625], 轻小说: [4454, 3295, 88], 公开接话体: [2792], 陌生化视角: [3625, 2812], 当场改词: [1610],
    体育竞技: [2788], 青春校园: [2896, 124], 声景叙事: [2828, 1605], 灵异民俗: [1885],
  }
  const controls69 = [["故事内文书体", 3560], ["军事战争", 1819], ["侦探推理", 343], ["公开接话体", 298]] as const
  const evidence70: Record<string, number[]> = {
    故人辨认: [3923], 侦探推理: [4444, 3063, 1245], 公开接话体: [4431, 4044], 声景叙事: [697, 2468, 1750],
    读者先知: [2626], 行旅叙事: [4484], 灵异民俗: [3887, 3921, 3465, 4456], 自辩露底: [1568], 悬疑恐怖: [1596],
    问答易手: [703], 身体校准: [449], 章回说书体: [84], 故事内文书体: [1824], 复沓变义: [3335], 轻小说: [1442],
  }
  const controls70 = [["身体校准", 3983], ["复沓变义", 1898], ["试作叙事", 2286]] as const
  const evidence71: Record<string, number[]> = {
    声景叙事: [3005, 803, 3376, 1396, 3012], 故事内文书体: [3458, 3829, 3939], 灵异民俗: [257, 4237, 1941],
    身体校准: [538], 故人辨认: [970, 3309], 读者先知: [3292], 悬疑恐怖: [3598], 陌生化视角: [547],
  }
  const controls71 = [["排演叙事", 1558], ["当场改词", 1883], ["所指未定", 4472], ["当场改词", 1413], ["故人辨认", 4275], ["复沓变义", 17], ["侦探推理", 767], ["照故事猜人", 1926]] as const
  const evidence72: Record<string, number[]> = {
    陌生化视角: [2144, 1744], 悬疑恐怖: [4524, 4128], 所指未定: [4336], 问答易手: [4360], 回望自叙: [4411, 4432, 483],
    青春校园: [3608, 4258, 4156], 声景叙事: [1790], 试作叙事: [3039], 轻小说: [4414, 3753, 3867], 假设推演体: [3421],
    现代魔法: [3883], 故事内文书体: [949], 身体校准: [2887], 当场改词: [1095],
  }
  const controls72 = [["故人辨认", 4015], ["行旅叙事", 3821], ["试作叙事", 3654], ["现代魔法", 3026]] as const
  const evidence73: Record<string, number[]> = {
    所指未定: [1817], 故事内文书体: [1324], 假设推演体: [3473], 声景叙事: [1320, 595], 轻小说: [3566, 615, 1727, 2342, 1065, 2186],
    陌生化视角: [2297, 3520], 言情: [3422], 青春校园: [3649], 试作叙事: [1722], 末世: [1298], 日式异界: [4446],
  }
  const controls73 = [["声景叙事", 691], ["轻小说", 754], ["悬疑恐怖", 2674], ["身体校准", 2341], ["现代魔法", 1852], ["自辩露底", 670]] as const
  const evidence74: Record<string, number[]> = {
    读者先知: [2864], 军事战争: [2902], 青春校园: [1720, 90, 73, 3449], 轻小说: [3247], 陌生化视角: [3629, 394],
    身体校准: [4192], 故事内文书体: [1111, 1409], 言情: [4186], 商战职场: [4297], 自辩露底: [3653], 问答易手: [4129],
    所指未定: [3072], 回望自叙: [4149], 公开接话体: [3380], 末世: [3271], 侦探推理: [1085],
  }
  const controls74 = [["回望自叙", 2860], ["排演叙事", 4075], ["所指未定", 561], ["故人辨认", 3205], ["游戏异界", 2466]] as const
  const evidence75: Record<string, number[]> = {
    所指未定: [4257, 3765], 复沓变义: [3450, 3550], 轻小说: [4377, 3622], 游戏异界: [2266, 4004], 言情: [3956],
    食味叙事: [1354], 陌生化视角: [1281], 问答易手: [3669], 照故事猜人: [4221], 声景叙事: [1125, 3679, 39],
    故事内文书体: [1437], 军事战争: [1100],
  }
  const controls75 = [["复沓变义", 1405], ["自辩露底", 2635], ["章回说书体", 4077], ["回望自叙", 43], ["排演叙事", 2174], ["身体校准", 4425]] as const
  const evidence76: Record<string, number[]> = {
    所指未定: [3454], 读者先知: [4194, 2565], 陌生化视角: [2774, 2670], 照故事猜人: [2796],
    商战职场: [2584, 3186], 声景叙事: [2736, 2741, 2080, 2821, 2088], 问答易手: [2586],
    食味叙事: [2198], 游戏异界: [2480], 故事内文书体: [1573], 史诗奇幻: [2573],
    回望自叙: [1964], 假设推演体: [2521],
  }
  const controls76 = [["故事内文书体", 2591], ["故事内文书体", 3177], ["复沓变义", 1764], ["所指未定", 2608], ["假设推演体", 2716], ["照故事猜人", 2413]] as const
  const evidence77: Record<string, number[]> = {
    自辩露底: [2644, 2531, 2932], 问答易手: [4166], 声景叙事: [3226], 复沓变义: [2837],
    轻小说: [2276, 2957], 陌生化视角: [2717, 2873, 2388, 3060], 游戏异界: [2569],
    身体校准: [2594], 读者先知: [2734], 回望自叙: [3236],
  }
  const controls77 = [["商战职场", 3413], ["回望自叙", 2761], ["游戏异界", 3379], ["陌生化视角", 2518], ["侦探推理", 2641], ["自辩露底", 4405], ["回望自叙", 2933], ["照故事猜人", 2974], ["照故事猜人", 4513]] as const
  const evidence78: Record<string, number[]> = {
    排演叙事: [816], 回望自叙: [499, 1818, 2740, 4099], 问答易手: [1992, 3926],
    故事内文书体: [4469, 2393, 3344, 4516], 悬疑恐怖: [3345], 陌生化视角: [3223, 4255],
    声景叙事: [141, 4001, 2658], 读者先知: [1350, 3993], 当场改词: [1766, 1243],
  }
  const controls78 = [["侦探推理", 759], ["声景叙事", 3927], ["假设推演体", 1665], ["游戏异界", 1765], ["问答易手", 448]] as const
  const evidence79: Record<string, number[]> = {
    声景叙事: [4085, 3045, 4443], 轻小说: [1822], 故事内文书体: [4479, 1710],
    身体校准: [3919], 回望自叙: [3035], 问答易手: [3117],
  }
  const controls79 = [["商战职场", 3954], ["回望自叙", 1501], ["陌生化视角", 2057], ["排演叙事", 3899], ["读者先知", 1822], ["身体校准", 3789], ["故事内文书体", 4035]] as const
  // A control can be named in the boundary discussion; it must not become a positive source or command.
  for (const [name, suffix] of [["身体校准", 3657], ["试作叙事", 3586], ["照故事猜人", 3659], ["自辩露底", 3845], ["故事内文书体", 622], ["读者先知", 4498], ["试作叙事", 919], ["食味叙事", 4163], ["声景叙事", 775], ["故事内文书体", 637], ["自辩露底", 1052], ["身体校准", 2309], ["故人辨认", 1103], ["身体校准", 3067], ["行旅叙事", 3611], ["故人辨认", 2410], ["食味叙事", 3428], ["偏心清单", 2720], ["动物感知视角", 2960], ["排演叙事", 4424], ["排演叙事", 523], ["故人辨认", 3010], ["排演叙事", 1549], ["排演叙事", 1116], ["故事内文书体", 1334], ["公开接话体", 3229], ["排演叙事", 3184], ["排演叙事", 2540], ["商战职场", 1594], ["故事内文书体", 1438], ["身体校准", 1474], ["食味叙事", 1181], ["食味叙事", 266], ["商战职场", 4062], ["故事内文书体", 2250], ["侦探推理", 3588], ["侦探推理", 4492], ["动物感知视角", 3924], ["假设推演体", 1453], ["故事内文书体", 4105], ["故人辨认", 4374], ["侦探推理", 3291], ["侦探推理", 4013], ["故事内文书体", 1356], ["食味叙事", 3343], ["食味叙事", 3606], ["故事内文书体", 1775], ["种田", 2759], ["食味叙事", 3626], ["游戏异界", 1931], ["食味叙事", 3427], ["商战职场", 2420], ["食味叙事", 2870], ["故事内文书体", 1109], ["食味叙事", 2209], ["照故事猜人", 2915], ["食味叙事", 2162], ["食味叙事", 1411], ["侦探推理", 4212], ["食味叙事", 4458], ["照故事猜人", 814], ["故人辨认", 4435], ["照故事猜人", 3191], ["食味叙事", 3346], ["排演叙事", 3557], ["故人辨认", 1563], ["故人辨认", 332], ["偏心清单", 4522], ["食味叙事", 3183], ["排演叙事", 1649], ["故事内文书体", 3967], ["食味叙事", 1875], ["故人辨认", 3301], ["故人辨认", 2392], ["食味叙事", 4220], ["偏心清单", 2640], ["故人辨认", 1174], ["行旅叙事", 3892], ["故事内文书体", 4008], ["食味叙事", 4455], ["食味叙事", 4068], ["排演叙事", 4334], ["当场改词", 4224], ["侦探推理", 4242], ["故人辨认", 1299], ["故人辨认", 1268], ["故事内文书体", 1796], ["排演叙事", 3329], ["故人辨认", 2274], ["游戏异界", 3783], ["当场改词", 2062], ["行旅叙事", 1146], ["排演叙事", 4120], ["侦探推理", 3432], ["身体校准", 2744], ["身体校准", 1695], ["侦探推理", 1091], ["排演叙事", 1858], ["故事内文书体", 1651], ["故事内文书体", 4335], ["排演叙事", 608], ["食味叙事", 1639], ["食味叙事", 1410], ["故人辨认", 1278], ["当场改词", 4488], ["故事内文书体", 3272], ["故事内文书体", 1997], ["排演叙事", 1574], ["食味叙事", 3744], ["商战职场", 318], ["食味叙事", 971], ["排演叙事", 3115], ["故事内文书体", 1996], ["故人辨认", 3371], ["故事内文书体", 880], ["食味叙事", 1754], ["照故事猜人", 3180], ["食味叙事", 895], ...controls67, ...controls68, ...controls69, ...controls70, ...controls71, ...controls72, ...controls73, ...controls74, ...controls75, ...controls76, ...controls77, ...controls78, ...controls79] as const) {
    const text = await container.workspace.readMarkdown(a, `表现输出/笔风规则/${name}.md`)
    const [samples, commands] = text.split("## Niko 正文样本与适用边界")[1]!.split("## 文库命令")
    expect(samples).not.toContain(`（\`wenku8-${suffix}\`，馆藏标签：`)
    expect(commands).not.toContain(`wenku8-${suffix} `)
  }
  for (const [name, suffixes] of [evidence12, evidence13, evidence14, evidence15, evidence16, evidence17, evidence18, evidence19, evidence20, evidence21, evidence22, evidence23, evidence24, evidence25, evidence26, evidence27, evidence28, evidence29, evidence30, evidence31, evidence32, evidence33, evidence34, evidence35, evidence36, evidence37, evidence38, evidence39, evidence40, evidence41, evidence42, evidence43, evidence44, evidence45, evidence46, evidence47, evidence48, evidence49, evidence50, evidence51, evidence52, evidence53, evidence54, evidence55, evidence56, evidence57, evidence58, evidence59, evidence60, evidence61, evidence62, evidence63, evidence64, evidence65, evidence66, evidence67, evidence68, evidence69, evidence70, evidence71, evidence72, evidence73, evidence74, evidence75, evidence76, evidence77, evidence78, evidence79].flatMap(batch => Object.entries(batch))) {
    const text = (await container.workspace.readMarkdown(a, `表现输出/笔风规则/${name}.md`)).replace(/\r\n/g, "\n")
    expect(text).toMatch(/^# .+\n\n\*\*适用标签：\*\* .+\n\n\*\*描述：\*\* .+/u)
    const [body, commands] = text.split("## 文库命令")
    const samples = (body ?? "").split("## Niko 正文样本与适用边界")[1] ?? ""
    for (const n of suffixes) {
      const id = `wenku8-${n}`
      const cited = samples.split("\n").filter(line => line.startsWith("- 《") && line.includes(`（\`${id}\`，馆藏标签：`))
      expect(cited).toHaveLength(1)
      expect(cited[0]).toMatch(/第\d+–\d+(?:、\d+–\d+)*行/u)
      expect(commands).toContain(`nikowenku-archive info ${id} --json --site https://nikoniko.cn/nikowenku-archive/`)
      expect(commands).toContain(`nikowenku-archive download ${id} --output ./${id}.txt --json --site https://nikoniko.cn/nikowenku-archive/`)
    }
  }
  expect(report.inventory.filter((entry) => entry.kind === "file" && entry.path.startsWith("表现输出/描写规则/"))).toHaveLength(11)
  expect(report.inventory.filter((entry) => entry.kind === "file" && entry.path.startsWith("表现输出/小说大类规则/"))).toHaveLength(3)
  expect(report.inventory.filter((entry) => entry.kind === "file" && entry.path.startsWith("表现输出/小说次大类规则/"))).toHaveLength(5)
  for (const [path, heading] of [
    ["表现输出/小说大类规则/爽文.md", "# 爽文"],
    ["表现输出/小说大类规则/日系轻小说.md", "# 日系轻小说"],
    ["表现输出/小说大类规则/传统文学.md", "# 传统文学"],
    ["表现输出/小说次大类规则/飞卢.md", "# 飞卢"],
    ["表现输出/小说次大类规则/起点.md", "# 起点"],
    ["表现输出/小说次大类规则/番茄.md", "# 番茄"],
    ["表现输出/小说次大类规则/刺猬猫.md", "# 刺猬猫"],
    ["表现输出/小说次大类规则/菠萝包.md", "# 菠萝包"],
  ] as const) {
    const markdown = await container.workspace.readMarkdown(a, path)
    expect(markdown).toContain(heading)
    expect(markdown).toContain("## 来源与适用边界")
  }
  expect(await container.workspace.readMarkdown(a, "表现输出/小说大类规则/日系轻小说.md"))
    .toContain("没有适用于所有出版社、读者和作品的统一定义或必要条件")
  await container.workspace.saveUserMarkdown(a, path, "shared edit")
  expect(await container.workspace.readMarkdown(b, path)).toBe("shared edit")
  await container.workspace.saveUserMarkdown(a, "表现输出/本作品描写/私有.md", "private")
  await expect(container.workspace.readMarkdown(b, "表现输出/本作品描写/私有.md")).rejects.toThrow()
  const importRoot = join(root, "import")
  await mkdir(importRoot)
  await writeFile(join(importRoot, "新规则.md"), "imported")
  await container.workspace.importMarkdownFiles(a, "表现输出/笔风规则", [join(importRoot, "新规则.md")])
  expect(await container.workspace.readMarkdown(b, "表现输出/笔风规则/新规则.md")).toBe("imported")
  await container.workspace.importMarkdownFolder(a, "表现输出/描写规则/导入", importRoot)
  expect(await container.workspace.readMarkdown(b, "表现输出/描写规则/导入/新规则.md")).toBe("imported")
  await container.workspace.removeUserMarkdown(b, path)
  await container.close()
  containers.pop()
  const restarted = await BackendContainer.open(options)
  containers.push(restarted)
  await restarted.openProject(a)
  await expect(restarted.workspace.readMarkdown(a, path)).rejects.toThrow()
  expect((await restarted.workspace.validate(a)).inventory.some((entry) => entry.path === path)).toBe(false)
})

it("migrates legacy presets without overwriting conflicts or reviving deleted files", async () => {
  const root = await mkdtemp(join(tmpdir(), "worldseed-shared-"))
  roots.push(root)
  const container = await BackendContainer.open({ applicationDataRoot: join(root, "data"), promptPackageRoot, model: new FakeAiModelAdapter() })
  containers.push(container)
  const legacy = join(root, "legacy")
  const folder = join(legacy, "表现输出", "笔风规则")
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, "仙侠.md"), "legacy variant")
  await writeFile(join(folder, "自定义.md"), "legacy custom")
  // Opening an unregistered legacy workspace can fail registration after migrating its files.
  await expect(container.openProject(legacy)).rejects.toThrow()
  const shared = join(root, "data", "shared-workspace", "表现输出", "笔风规则")
  expect(await readFile(join(shared, "自定义.md"), "utf8")).toBe("legacy custom")
  expect(await readFile(join(folder, "仙侠.md"), "utf8")).toBe("legacy variant")
  const variants = (await readdir(shared)).filter((name) => name.startsWith("仙侠-迁移-"))
  expect(variants).toHaveLength(1)
  expect(await readFile(join(shared, variants[0] ?? "missing"), "utf8")).toBe("legacy variant")
  await container.workspace.removeUserMarkdown(legacy, "表现输出/笔风规则/自定义.md")
  await expect(container.openProject(legacy)).rejects.toThrow()
  await expect(readFile(join(shared, "自定义.md"))).rejects.toThrow()
})

it("keeps shared rules outside project history, including older snapshots", async () => {
  const root = await mkdtemp(join(tmpdir(), "worldseed-shared-"))
  roots.push(root)
  const container = await BackendContainer.open({ applicationDataRoot: join(root, "data"), promptPackageRoot, model: new FakeAiModelAdapter() })
  containers.push(container)
  const project = join(root, "project")
  await container.createProject({ projectId: "11111111-1111-4111-8111-111111111111", displayName: "Project", workspaceRootRef: project })
  const history = new NodeWorkspaceSnapshotAdapter(container.workspace)
  const snapshot = await history.capture(project)
  expect(snapshot.files.some((file) => file.relativePath.startsWith("表现输出/笔风规则/"))).toBe(false)
  const path = "表现输出/笔风规则/仙侠.md"
  await container.workspace.saveUserMarkdown(project, path, "new global content")
  await history.restore(project, { ...snapshot, files: [...snapshot.files, { relativePath: path, gitPath: `workspace/${path}`, content: "old", digest: "legacy", size: 3 }] })
  expect(await container.workspace.readMarkdown(project, path)).toBe("new global content")
  await expect(readFile(join(project, path))).rejects.toThrow()
})

it("routes imports at the parent directory and rejects shared-directory junctions", async () => {
  const root = await mkdtemp(join(tmpdir(), "worldseed-shared-"))
  roots.push(root)
  const container = await BackendContainer.open({ applicationDataRoot: join(root, "data"), promptPackageRoot, model: new FakeAiModelAdapter() })
  containers.push(container)
  const project = join(root, "project")
  await container.createProject({ projectId: "11111111-1111-4111-8111-111111111111", displayName: "Project", workspaceRootRef: project })
  const incoming = join(root, "incoming")
  await mkdir(join(incoming, "笔风规则"), { recursive: true })
  await writeFile(join(incoming, "笔风规则", "导入预设.md"), "parent import")
  await container.workspace.importMarkdownFolder(project, "表现输出", incoming)
  expect(await container.workspace.readMarkdown(project, "表现输出/笔风规则/导入预设.md")).toBe("parent import")
  await expect(readFile(join(project, "表现输出/笔风规则/导入预设.md"))).rejects.toThrow()
  const outside = join(root, "outside")
  await mkdir(outside)
  await writeFile(join(outside, "protected.md"), "protected")
  await symlink(outside, join(root, "data/shared-workspace/表现输出/笔风规则/escape"), "junction")
  const path = "表现输出/笔风规则/escape/protected.md"
  await expect(container.workspace.readMarkdown(project, path)).rejects.toThrow()
  await expect(container.workspace.saveUserMarkdown(project, path, "bad")).rejects.toThrow()
  await expect(container.workspace.removeUserMarkdown(project, path)).rejects.toThrow()
  await expect(container.workspace.saveUserMarkdown(project, "表现输出/笔风规则/../../bad.md", "bad")).rejects.toThrow()
  expect(await readFile(join(outside, "protected.md"), "utf8")).toBe("protected")
})
