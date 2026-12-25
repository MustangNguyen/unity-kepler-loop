// Run in a disposable Unity project containing RuntimeSpriteProbe.cs:
// Unity -batchmode -nographics -projectPath PROJECT -executeMethod KeplerLoop.RuntimeSpriteProbeFixture.Run -logFile LOG
using System;
using System.IO;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine;

namespace KeplerLoop
{
    [InitializeOnLoad]
    public static class RuntimeSpriteProbeFixture
    {
        const string ActiveKey = "KeplerLoop.RuntimeSpriteProbeFixture";
        const string TexturePath = "Assets/ProbeFixture.png";

        static RuntimeSpriteProbeFixture()
        {
            EditorApplication.playModeStateChanged += OnModeChanged;
            if (SessionState.GetBool(ActiveKey, false) && EditorApplication.isPlaying)
                EditorApplication.delayCall += Verify;
        }

        public static void Run()
        {
            var texture = new Texture2D(8, 8);
            File.WriteAllBytes(TexturePath, texture.EncodeToPNG());
            UnityEngine.Object.DestroyImmediate(texture);
            AssetDatabase.ImportAsset(TexturePath, ImportAssetOptions.ForceSynchronousImport);
            var importer = (TextureImporter)AssetImporter.GetAtPath(TexturePath);
            importer.textureType = TextureImporterType.Sprite;
            importer.spriteImportMode = SpriteImportMode.Single;
            importer.SaveAndReimport();
            EditorSceneManager.NewScene(NewSceneSetup.EmptyScene, NewSceneMode.Single);
            SessionState.SetBool(ActiveKey, true);
            EditorApplication.isPlaying = true;
        }

        static void OnModeChanged(PlayModeStateChange mode)
        {
            if (mode == PlayModeStateChange.EnteredPlayMode && SessionState.GetBool(ActiveKey, false))
                EditorApplication.delayCall += Verify;
        }

        static void Verify()
        {
            if (!SessionState.GetBool(ActiveKey, false))
                return;
            SessionState.SetBool(ActiveKey, false);
            try
            {
                var root = new GameObject("Root");
                var receiver = new GameObject("Receiver");
                receiver.transform.SetParent(root.transform);
                var renderer = receiver.AddComponent<SpriteRenderer>();
                renderer.sprite = AssetDatabase.LoadAssetAtPath<Sprite>(TexturePath);
                var observed = RuntimeSpriteProbe.Observe(root, "Root/Receiver", "SpriteRenderer", "sprite", true);
                if (observed == null || observed.path != TexturePath ||
                    !AssetDatabase.TryGetGUIDAndLocalFileIdentifier(renderer.sprite, out string guid, out long fileId) ||
                    guid != observed.guid || fileId.ToString() != observed.file_id)
                    throw new InvalidOperationException("Incorrect live sprite identity.");

                bool rejected = false;
                try { RuntimeSpriteProbe.Observe(root, "Root/Receiver", "SpriteRenderer", "sprite", false); }
                catch (InvalidOperationException) { rejected = true; }
                if (!rejected)
                    throw new InvalidOperationException("Probe accepted an unready state.");
                renderer.sprite = null;
                if (RuntimeSpriteProbe.Observe(root, "Root/Receiver", "SpriteRenderer", "sprite", true) != null)
                    throw new InvalidOperationException("Probe returned identity for an empty receiver.");
                Debug.Log("Kepler Play Mode probe fixture passed.");
                EditorApplication.Exit(0);
            }
            catch (Exception error)
            {
                Debug.LogException(error);
                EditorApplication.Exit(1);
            }
        }
    }
}
