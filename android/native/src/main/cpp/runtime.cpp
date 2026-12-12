#include <jni.h>
#include <node.h>
#include <string>
#include <vector>

extern "C" JNIEXPORT jint JNICALL
Java_com_worldseed_mobile_WorkbenchActivity_runNode(JNIEnv* env, jclass, jstring script, jstring data_dir, jstring token, jstring manifest_url) {
    const char* script_utf = env->GetStringUTFChars(script, nullptr);
    if (!script_utf) return 1;
    const char* data_utf = env->GetStringUTFChars(data_dir, nullptr);
    if (!data_utf) {
        env->ReleaseStringUTFChars(script, script_utf);
        return 1;
    }
    // libuv expects argv strings to be laid out consecutively.
    std::vector<char> storage;
    const char* token_utf = env->GetStringUTFChars(token, nullptr);
    if (!token_utf) {
        env->ReleaseStringUTFChars(script, script_utf);
        env->ReleaseStringUTFChars(data_dir, data_utf);
        return 1;
    }
    const char* manifest_utf = env->GetStringUTFChars(manifest_url, nullptr);
    if (!manifest_utf) {
        env->ReleaseStringUTFChars(script, script_utf);
        env->ReleaseStringUTFChars(data_dir, data_utf);
        env->ReleaseStringUTFChars(token, token_utf);
        return 1;
    }
    const std::string args[] = {"starseafolio", script_utf, data_utf, token_utf, manifest_utf};
    constexpr int argc = sizeof(args) / sizeof(args[0]);
    char* argv[argc + 1] = {};
    env->ReleaseStringUTFChars(script, script_utf);
    env->ReleaseStringUTFChars(data_dir, data_utf);
    env->ReleaseStringUTFChars(token, token_utf);
    env->ReleaseStringUTFChars(manifest_url, manifest_utf);
    for (const auto& arg : args) {
        storage.insert(storage.end(), arg.begin(), arg.end());
        storage.push_back('\0');
    }
    size_t offset = 0;
    for (int i = 0; i < argc; ++i) {
        argv[i] = storage.data() + offset;
        offset += args[i].size() + 1;
    }
    return node::Start(argc, argv);
}
