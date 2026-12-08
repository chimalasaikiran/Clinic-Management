import { Text } from '@/components/ui/Text';

/**
 * A sentence with one part in bold, written `**like this**` so a translation can move it. The part keeps its
 * own style through `boldClassName`.
 */
export function Rich({ text, boldClassName }: { text: string; boldClassName: string }) {
  return (
    <>
      {text.split(/\*\*(.+?)\*\*/g).map((part, index) =>
        index % 2 ? (
          <Text key={index} className={boldClassName}>
            {part}
          </Text>
        ) : (
          part
        ),
      )}
    </>
  );
}
