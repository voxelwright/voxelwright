"""A part can be in several collections. One visible path is sufficient."""


def renderable_objects(scene):
    def objects(collection):
        if not collection.hide_render:
            yield from collection.objects
            for child in collection.children:
                yield from objects(child)

    return {obj for obj in objects(scene.collection) if not obj.hide_render}
