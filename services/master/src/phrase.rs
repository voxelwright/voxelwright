//! A server's phrase: three words such as `foggy-pelican-trolley`, said aloud or put in a link, that find its lobby.
//!
//! The phrase is an HMAC of the server's key under a secret only this master holds (--phrase-key-file). So a server
//! that comes back with its key has its phrase again and the master stores nothing; and nobody can search at home for
//! a key that lands on someone else's phrase, only ask this master one registration at a time.
//!
//! A game that a player's page hosts has five words. A server has a password to keep strangers out and is mostly on the
//! list anyway; words are all that such a game has, and whoever has them also learns its host's address.

use hmac::{Hmac, Mac};
use sha2::Sha256;

/// 256 words each, so one byte picks one: 24 bits. A phrase leads to a lobby's name and its password prompt, no
/// further, and one address gets --lookups-per-minute tries.
const FIRST: &str = "\
     agile airy amber ample ancient arctic artful autumn awake balmy bold bouncy brave breezy \
     bright brisk bronze bubbly bumpy busy calm candid careful casual chilly chunky civic classic \
     clean clever cloudy coastal cobalt comfy copper cosmic cozy crafty creamy crimson crisp \
     crystal curious curly dainty dancing dapper daring dawn decent deep denim dizzy double \
     dreamy dusty eager early earnest easy elegant emerald epic evening exact fabled famous fancy \
     festive fiery final first flashy floral fluffy foggy fond formal free fresh frosty funky \
     funny fuzzy gentle giant giddy gifted glad global glossy golden grand green groovy handy \
     happy hardy hasty hazy hearty helpful hidden hollow honest humble hungry icy indigo inland \
     ivory jade jazzy jolly joyful jumbo jumpy keen kind lanky large lasting lazy leafy lemon \
     level light limber little lively local lofty loud loyal lucky lunar magic major marine \
     mellow merry mighty mild minty misty modern moonlit morning mossy navy neat nimble noble odd \
     olive open orange outer paper peppy perky pink plucky plush polite primal prime proud purple \
     quick quiet quirky rapid rare ready regal rich ripe rocky rosy round royal ruby rugged \
     rustic rusty sandy satin savvy secret serene shady sharp shiny silent silky silver simple \
     sleek sleepy smart smoky smooth snappy snowy snug social soft solar solid speedy spicy \
     stable starry steady stormy strong sturdy sudden summer sunlit sunny super swift tall tame \
     tender tidy timely tiny toasty tropic true trusty upbeat urban useful vast velvet violet \
     vivid vocal warm wavy whole wide wild windy winter wise witty wooden woolly young zany zesty";

const SECOND: &str = "\
     acrobat admiral albatross alligator alpaca antelope armadillo astronaut badger baker bandit \
     barista beagle beaver beekeeper beetle bishop bison bluebird bobcat bronco buffalo builder \
     bulldog bumblebee butterfly buzzard camel canary captain caribou carpenter catfish chameleon \
     cheetah chef chicken chimp chipmunk cicada clam clown cobra collie composer condor conductor \
     corgi cormorant cougar cowboy coyote crab crane cricket crow cyclist dancer dingo diver \
     doctor dolphin donkey dove dragon driver drummer duck eagle egret elephant elk emu explorer \
     falcon farmer ferret finch firefly flamingo fox frog gardener gazelle gecko gibbon giraffe \
     goat goldfish goose gopher gorilla grizzly grouse gull guppy hamster hawk hedgehog heron \
     hippo hornet husky ibex ibis iguana impala jackal jaguar kangaroo kestrel kitten kiwi koala \
     ladybug lamb lark lemming lemur leopard lion lizard llama lobster lynx macaw mackerel magpie \
     mallard mammoth manatee mantis marmot marten meerkat minnow mole mongoose monkey moose moth \
     mouse mule mustang narwhal newt nomad ocelot octopus orca oriole osprey ostrich otter owl \
     oyster painter panda panther parrot peacock pelican penguin pheasant phoenix pigeon pilot \
     pioneer piranha platypus plover plumber poet pony poodle possum puffin pug puma puppy python \
     quail quokka rabbit raccoon ranger raptor raven reindeer rhino robin rooster sailor salmon \
     sardine scorpion seagull seahorse seal sealion shark sheep hound shrimp singer skater \
     skipper skunk skylark sloth snail snake spaniel sparrow spider squid squirrel stallion \
     starfish starling stingray stoat stork surfer swallow swan tadpole tailor tapir tern terrier \
     tiger toad tortoise toucan trout tuna turtle unicorn urchin viking viper vulture wallaby \
     walrus warbler warthog weasel whale whippet wizard wolf wombat wren yak zebra";

const THIRD: &str = "\
     acorn airport alley almond anchor antenna apple apron arcade archway artichoke atlas attic \
     avenue avocado awning backpack bagel balcony balloon bamboo banana banjo basil basket bay \
     beach beacon bell bench bicycle biscuit blanket blossom blueberry boardwalk boat bonfire \
     book bottle bramble bridge broccoli bucket burrito button cabin cable cactus camera campfire \
     canal candle canoe canyon caramel carousel castle cedar cello chapel cherry chimney cinnamon \
     citrus clock clover coconut coffee comet compass cookie cottage cove crater creek crossing \
     cupcake custard cypress daisy diamond diner dock domino doorbell drum dumpling dune elevator \
     engine espresso factory feather fern ferry fiddle fiesta firework flagpole flute forest \
     fountain galaxy garage garden garland gate geyser ginger glacier glider grape gravel guitar \
     hammock helmet highway hill honey horizon iceberg igloo island jacket jigsaw jukebox jungle \
     kettle keyboard kite ladder lagoon lake lamp lantern laundry lily locket lunchbox mandolin \
     mango market meadow melon meteor mirror mitten monument moon mountain muffin mural mushroom \
     napkin nectar noodle notebook nutmeg oasis ocean omelet orchard orchid oven paddle pagoda \
     pancake papaya parade parcel park pasta peach peanut pebble pencil piano picnic pier pillow \
     pinecone pizza planet plaza pocket popcorn postcard pretzel puddle pumpkin puzzle pyramid \
     quilt radio raft railway rainbow raincoat raisin ravioli ribbon river road roof saddle \
     sandal sandwich scarf sidewalk signal skylight skyline sofa spark station stream suitcase \
     sunrise sunset taco taxi teapot tent terrace thimble thunder ticket toaster tomato tower \
     trail trolley trombone trumpet tugboat tulip tunnel turnip umbrella valley vanilla village \
     violin volcano waffle wagon walnut wharf whistle willow windmill window yacht yogurt zipper";

pub struct Phrases {
    secret: [u8; 32],
    words: [Vec<&'static str>; 3],
}

impl Phrases {
    pub fn new(secret: [u8; 32]) -> Self {
        let words = [FIRST, SECOND, THIRD].map(|l| l.split_ascii_whitespace().collect());
        Phrases { secret, words }
    }

    /// A key's phrase. `turn` is 0 but where another key's lobby already has that phrase: then the next one.
    pub fn of(&self, key: &[u8; 32], turn: u8) -> String {
        let mut mac = Hmac::<Sha256>::new_from_slice(&self.secret).expect("any key length");
        mac.update(key);
        mac.update(&[turn]);
        self.said::<3>(mac)
    }

    /// The same for a game a page hosts: 40 bits, and never the start of what a server with that key would get.
    pub fn of_page(&self, key: &[u8; 32], turn: u8) -> String {
        let mut mac = Hmac::<Sha256>::new_from_slice(&self.secret).expect("any key length");
        mac.update(b"page");
        mac.update(key);
        mac.update(&[turn]);
        self.said::<PAGE_WORDS>(mac)
    }

    /// The first `N` bytes as words, a list after the other and round again.
    fn said<const N: usize>(&self, mac: Hmac<Sha256>) -> String {
        let out = mac.finalize().into_bytes();
        let words: [&str; N] =
            std::array::from_fn(|i| self.words[i % self.words.len()][out[i] as usize]);
        words.join("-")
    }
}

/// Words for a game a page hosts.
pub const PAGE_WORDS: usize = 5;

/// Whether something typed has a phrase's shape, in lower case. Which words it holds is for the lobbies to say.
pub fn shape(s: &str) -> Option<String> {
    words(s, 3)
}

/// The same for a page's game.
pub fn page_shape(s: &str) -> Option<String> {
    words(s, PAGE_WORDS)
}

fn words(s: &str, count: usize) -> Option<String> {
    let s = s.to_ascii_lowercase();
    let ok = |w: &str| (2..=11).contains(&w.len()) && w.bytes().all(|b| b.is_ascii_lowercase());
    (s.split('-').count() == count && s.split('-').all(ok)).then_some(s)
}

/// A server's key as it sends it: 64 hex characters.
pub fn key(s: &str) -> Result<[u8; 32], String> {
    let wrong = || "key is not 64 hex characters".to_string();
    if s.len() != 64 || !s.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(wrong());
    }
    let mut out = [0; 32];
    for (i, b) in out.iter_mut().enumerate() {
        *b = u8::from_str_radix(&s[2 * i..2 * i + 2], 16).map_err(|_| wrong())?;
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn every_byte_has_its_own_plain_word() {
        let mut seen = HashSet::new();
        for list in Phrases::new([0; 32]).words {
            assert_eq!(list.len(), 256);
            for w in list {
                assert!(seen.insert(w), "{w} is there twice");
                assert!(shape(&format!("{w}-{w}-{w}")).is_some(), "{w}");
            }
        }
    }

    #[test]
    fn a_key_keeps_its_phrase_and_a_secret_changes_it() {
        let (a, b) = (Phrases::new([1; 32]), Phrases::new([2; 32]));
        assert_eq!(a.of(&[7; 32], 0), Phrases::new([1; 32]).of(&[7; 32], 0));
        assert_ne!(a.of(&[7; 32], 0), a.of(&[8; 32], 0));
        assert_ne!(a.of(&[7; 32], 0), a.of(&[7; 32], 1));
        assert_ne!(a.of(&[7; 32], 0), b.of(&[7; 32], 0));
    }

    #[test]
    fn a_pages_five_words_are_its_own() {
        let p = Phrases::new([1; 32]);
        let said = p.of_page(&[7; 32], 0);
        assert_eq!(said, Phrases::new([1; 32]).of_page(&[7; 32], 0));
        assert_eq!(page_shape(&said.to_uppercase()).unwrap(), said);
        assert!(shape(&said).is_none() && page_shape(&p.of(&[7; 32], 0)).is_none());
        assert!(!said.starts_with(&p.of(&[7; 32], 0)));
        assert_ne!(said, p.of_page(&[7; 32], 1));
        assert_ne!(said, p.of_page(&[8; 32], 0));
        assert_ne!(said, Phrases::new([2; 32]).of_page(&[7; 32], 0));
        // The longest there can be, and the front takes 48 (services/deploy/play-server/front.caddy).
        let longest = |i: usize| p.words[i % 3].iter().map(|w| w.len()).max().unwrap();
        let most = (0..PAGE_WORDS).map(longest).sum::<usize>() + PAGE_WORDS - 1;
        assert!(most <= 48, "{most} characters");
    }

    #[test]
    fn shapes_and_keys() {
        assert_eq!(
            shape("Foggy-Pelican-Trolley").unwrap(),
            "foggy-pelican-trolley"
        );
        for bad in [
            "foggy-pelican",
            "foggy-pelican-trolley-x",
            "foggy--trolley",
            "f0ggy-pelican-trolley",
            "../a-b-c",
        ] {
            assert!(shape(bad).is_none(), "{bad}");
        }
        assert_eq!(key(&"0f".repeat(32)).unwrap(), [15; 32]);
        for bad in ["", "0f", &"zz".repeat(32), &"+1".repeat(32)] {
            assert!(key(bad).is_err(), "{bad}");
        }
    }
}
