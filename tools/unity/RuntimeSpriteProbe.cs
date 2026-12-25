// Install in an Editor assembly used by the approved Unity Play Mode runner.
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Reflection;
using UnityEditor;
using UnityEngine;
using Object = UnityEngine.Object;

namespace KeplerLoop
{
    public static class RuntimeSpriteProbe
    {
        [Serializable]
        public sealed class SpriteIdentity
        {
            public string path;
            public string guid;
            public string file_id;
        }

        public static SpriteIdentity Observe(
            GameObject liveRoot, string hierarchy, string componentName, string field,
            bool stateReady, int? componentIndex = null, string objectFileId = null, string componentFileId = null)
        {
            if (!EditorApplication.isPlaying || !stateReady)
                throw new InvalidOperationException("Play Mode and the approved ready condition are required.");
            if (!liveRoot || !liveRoot.activeInHierarchy || !liveRoot.scene.IsValid())
                throw new InvalidOperationException("The state driver must identify an active live root.");

            var names = hierarchy.Split('/');
            if (!MatchesName(liveRoot.transform, names[0]))
                throw new InvalidOperationException("The live root does not match the locator.");

            IEnumerable<Transform> candidates = new[] { liveRoot.transform };
            foreach (string name in names.Skip(1))
                candidates = candidates.SelectMany(Children).Where(child => MatchesName(child, name)).ToArray();

            var receivers = candidates.Where(item => item.gameObject.activeInHierarchy &&
                MatchesFileId(item.gameObject, objectFileId)).ToArray();
            if (receivers.Length != 1)
                throw new InvalidOperationException($"Expected one live receiver at {hierarchy}. Found {receivers.Length}.");

            var components = receivers[0].GetComponents<Component>().Where(item => item &&
                (item.GetType().FullName == componentName || item.GetType().Name == componentName)).ToArray();
            if (componentIndex.HasValue)
                components = components.Skip(componentIndex.Value).Take(1).ToArray();
            components = components.Where(item => MatchesFileId(item, componentFileId)).ToArray();
            if (components.Length != 1)
                throw new InvalidOperationException($"Expected one {componentName} at {hierarchy}. Found {components.Length}.");

            var sprite = ReadSprite(components[0], field);
            if (!sprite || !AssetDatabase.TryGetGUIDAndLocalFileIdentifier(sprite, out string guid, out long fileId))
                return null;
            var path = AssetDatabase.GetAssetPath(sprite);
            if (string.IsNullOrEmpty(path) || fileId == 0)
                return null;
            return new SpriteIdentity
            {
                path = path,
                guid = guid,
                file_id = fileId.ToString(CultureInfo.InvariantCulture)
            };
        }

        private static IEnumerable<Transform> Children(Transform parent)
        {
            for (int i = 0; i < parent.childCount; i++)
                yield return parent.GetChild(i);
        }

        private static bool MatchesName(Transform transform, string name)
        {
            var source = PrefabUtility.GetCorrespondingObjectFromSource(transform.gameObject);
            return transform.name == name || (source && source.name == name) ||
                transform.name == name + "(Clone)";
        }

        private static bool MatchesFileId(Object candidate, string expected)
        {
            if (string.IsNullOrEmpty(expected))
                return true;
            var source = PrefabUtility.GetCorrespondingObjectFromSource(candidate);
            if (source && AssetDatabase.TryGetGUIDAndLocalFileIdentifier(source, out string _, out long localId))
                return localId.ToString(CultureInfo.InvariantCulture) == expected;
            var sceneId = GlobalObjectId.GetGlobalObjectIdSlow(candidate).targetObjectId;
            return sceneId != 0 && unchecked((long)sceneId).ToString(CultureInfo.InvariantCulture) == expected;
        }

        private static Sprite ReadSprite(Component component, string field)
        {
            // Prefer a live property such as Image.sprite. Serialized PPtr paths are also supported.
            const BindingFlags publicInstance = BindingFlags.Public | BindingFlags.Instance;
            var property = component.GetType().GetProperty(field, publicInstance);
            if (property != null && property.GetIndexParameters().Length == 0 && property.CanRead &&
                typeof(Sprite).IsAssignableFrom(property.PropertyType))
                return (Sprite)property.GetValue(component);
            var serialized = new SerializedObject(component).FindProperty(field);
            if (serialized == null || serialized.propertyType != SerializedPropertyType.ObjectReference)
                throw new InvalidOperationException($"The Sprite locator {component.GetType().FullName}.{field} does not exist.");
            return serialized.objectReferenceValue as Sprite;
        }
    }
}
